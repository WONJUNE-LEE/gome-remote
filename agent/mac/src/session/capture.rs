//! The capture's side of a session: starting it, restarting it when the system stops the
//! stream, and stopping it once no session is left.
use super::{Core, Hooks};
use crate::frame::{EncodedFrame, FrameTarget};
use crate::peer::PeerHandle;
use crate::size::{bitrate_cap, fit_to_display, Size};
use std::collections::VecDeque;
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

/// How many times a session's capture is restarted after the system stopped it, within
/// `RESTARTS_WITHIN`. One more and the session ends: something keeps stopping the stream.
const RESTARTS_MAX: usize = 3;
const RESTARTS_WITHIN: Duration = Duration::from_secs(60);

/// Stops the capture when no session is left to watch it. Caller holds `capture_on`.
pub(super) fn stop_if_idle(core: &Core, on: &mut bool) {
    if *on && core.slot.is_empty() {
        core.parts.capture.stop();
        *on = false;
        crate::log!("[session] ended; capture stopped");
    }
}

/// What `begin_capture` found when it looked at its session.
enum Plan {
    /// Replaced or ended meanwhile: the session that replaced it starts the capture itself,
    /// and an ended one has stopped it.
    Skip,
    /// Its peer died before the capture started.
    Dead,
    Go(Size, u32),
}

/// Starts (or re-targets) the capture for session `id`, after its answer has gone out.
///
/// No lock is held while the capture starts (ScreenCaptureKit can take tens of seconds when
/// the system is unhappy), apart from the one that keeps captures from starting or stopping
/// at the same time. A takeover that arrives meanwhile answers at once; its own start waits
/// its turn and re-targets the capture this one started.
pub(super) fn begin_capture(core: &Core, hooks: &Hooks, id: u64, peer: &PeerHandle) {
    let mut on = core.capture_on.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let plan = core
        .slot
        .with_current(id, || {
            if !peer.is_alive() {
                return Plan::Dead;
            }
            Plan::Go(*hooks.size.lock().unwrap(), hooks.controller.lock().unwrap().current())
        })
        .unwrap_or(Plan::Skip);
    let (size, bitrate) = match plan {
        Plan::Skip => return,
        Plan::Dead => {
            end_session(core, hooks, id, &mut on);
            return;
        }
        Plan::Go(size, bitrate) => (size, bitrate),
    };
    *on = true;
    let result = core.parts.capture.start(size, bitrate, hooks.target(peer));
    if let Err(e) = result {
        crate::log!("[session] capture did not start: {e}");
        peer.close();
        end_session(core, hooks, id, &mut on);
        return;
    }
    after_start(core, hooks, id, (size, bitrate), &mut on);
}

/// Session `id` is over for want of a capture (or a peer): finishes it, releases what it held and
/// stops the capture. Caller holds `capture_on`.
fn end_session(core: &Core, hooks: &Hooks, id: u64, on: &mut bool) {
    let ended = {
        let _life = core.lifecycle();
        core.slot.finished(id)
    };
    if ended {
        hooks.clip().end();
        core.parts.input.release_all();
    }
    // Nothing may keep capturing without a session.
    stop_if_idle(core, on);
}

/// What follows a capture start for session `id` that began with `started` (size, bitrate).
/// Caller holds `capture_on`.
fn after_start(core: &Core, hooks: &Hooks, id: u64, started: (Size, u32), on: &mut bool) {
    if core.slot.is_current(id) {
        // The page may have resized or the estimate moved while the capture was starting.
        // A resize can take seconds, so no lock is held over it: a `size` message that arrives
        // meanwhile can be overwritten by it, hence look again until the latest size is applied.
        let mut applied = started.0;
        loop {
            let latest = *hooks.size.lock().unwrap();
            if latest == applied {
                break;
            }
            core.parts.capture.resize(latest, bitrate_cap(latest)).unwrap_or_else(|e| crate::log!("[session] {e}"));
            applied = latest;
        }
        let current = hooks.controller.lock().unwrap().current();
        if current != started.1 {
            core.parts.capture.set_bitrate(current);
        }
    } else {
        // Superseded or ended while starting: a replacement's own start re-targets this
        // capture when it gets its turn; with no replacement the capture goes at once.
        stop_if_idle(core, on);
    }
}

/// What `restart_capture` found when it looked at its session.
enum Restart {
    /// Replaced, ended or its peer gone: whoever ended it stops the capture.
    Skip,
    /// The permission is gone, or the stream keeps being stopped: the session ends.
    GiveUp(&'static str),
    Go(Size, u32, usize),
}

/// The system stopped the capture stream under session `hooks` (a display that changes its mode
/// does that): restarts the capture for the same peer at the display's size now, so the session
/// survives. Runs on its own thread, started from ScreenCaptureKit's delegate callback, which a
/// capture start must not block. A session whose stream keeps being stopped, or whose restart
/// fails, ends as it did before restarts existed.
fn restart_capture(hooks: &Hooks) {
    let core = &hooks.core;
    let (id, Some(peer)) = (hooks.id(), hooks.peer.get()) else { return };
    let mut on = core.capture_on.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let granted = core.parts.platform.screen_recording_granted();
    let display = core.parts.platform.native_pixels();
    let plan = core
        .slot
        .with_current(id, || {
            if !peer.is_alive() {
                return Restart::Skip;
            }
            if !granted {
                return Restart::GiveUp("the screen recording permission is gone");
            }
            let Some(n) = hooks.restarts.lock().unwrap().take(Instant::now()) else {
                return Restart::GiveUp("the stream keeps being stopped");
            };
            // Under the slot's lock, like the page's `size` message, which uses the same values.
            let mut display_px = hooks.display_px.lock().unwrap();
            *display_px = display.unwrap_or(*display_px);
            let size = fit_to_display(*hooks.requested.lock().unwrap(), *display_px);
            *hooks.size.lock().unwrap() = size;
            let mut controller = hooks.controller.lock().unwrap();
            controller.set_cap(bitrate_cap(size));
            Restart::Go(size, controller.current(), n)
        })
        .unwrap_or(Restart::Skip);
    let (size, bitrate, n) = match plan {
        Restart::Skip => return,
        Restart::GiveUp(why) => {
            crate::log!("[session] the system stopped the capture; giving up: {why}");
            peer.close();
            end_session(core, hooks, id, &mut on);
            return;
        }
        Restart::Go(size, bitrate, n) => (size, bitrate, n),
    };
    crate::log!("[session] the system stopped the capture; restarting at {}x{} ({n}/{RESTARTS_MAX})", size.w, size.h);
    *on = true;
    if let Err(e) = core.parts.capture.start(size, bitrate, hooks.target(peer)) {
        crate::log!("[session] the system stopped the capture; giving up: it did not restart: {e}");
        peer.close();
        end_session(core, hooks, id, &mut on);
        return;
    }
    after_start(core, hooks, id, (size, bitrate), &mut on);
    // The picture is of another size now: the page needs a keyframe of it at once.
    if core.slot.is_current(id) {
        core.parts.capture.request_keyframe();
    }
}

/// When a session's capture was restarted after the system stopped it.
#[derive(Default)]
pub(super) struct RestartBudget(VecDeque<Instant>);
impl RestartBudget {
    /// Counts a restart at `now`: its number among those of the last `RESTARTS_WITHIN`, or
    /// `None` (nothing counted) when that would be more than `RESTARTS_MAX`.
    pub(super) fn take(&mut self, now: Instant) -> Option<usize> {
        self.0.retain(|&at| now.saturating_duration_since(at) < RESTARTS_WITHIN);
        if self.0.len() >= RESTARTS_MAX {
            return None;
        }
        self.0.push_back(now);
        Some(self.0.len())
    }
}

/// Where a session's capture sends its frames: to its peer, which the session also asks what
/// to do when the system stops the stream.
pub(super) struct SessionTarget {
    pub(super) peer: PeerHandle,
    pub(super) hooks: Weak<Hooks>,
}
impl FrameTarget for SessionTarget {
    fn send_frame(&self, frame: EncodedFrame) -> bool {
        self.peer.send_frame(frame)
    }
    fn behind(&self) -> bool {
        self.peer.behind()
    }
    fn stream_stopped(&self) {
        // Called on ScreenCaptureKit's delegate thread: the restart gets a thread of its own.
        match self.hooks.upgrade() {
            Some(hooks) => {
                std::thread::spawn(move || restart_capture(&hooks));
            }
            None => self.peer.close(),
        }
    }
}

impl Hooks {
    fn target(&self, peer: &PeerHandle) -> Arc<dyn FrameTarget> {
        Arc::new(SessionTarget { peer: peer.clone(), hooks: self.me.clone() })
    }
}
