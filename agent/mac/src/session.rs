//! The agent proper, free of the macOS frameworks so its decisions can be tested anywhere:
//! which requests are refused, how a session is installed, replaced and ended, and what
//! each session's hooks may touch (spec D3, D4, D5). `mac::agent` plugs the real capture,
//! input and system calls into it.
mod capture;

use crate::bitrate::BitrateController;
use crate::clipboard::{self, Board, ClipState, KeyAct};
use crate::frame::FrameTarget;
use crate::http::{Backend, SessionFailure, SessionRequest};
use crate::peer::{PeerHandle, PeerHooks, PeerParams};
use crate::protocol::{self, InputMsg};
use crate::size::{bitrate_cap, fit_to_display, Size};
use crate::slot::{Closer, Slot};
use crate::status::{screen_of, Accessibility, DisplayState, Status};
use capture::{begin_capture, stop_if_idle, RestartBudget};
use std::any::Any;
use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, Weak};
use std::time::Duration;

const VERSION: &str = env!("CARGO_PKG_VERSION");
/// Used when the display's size cannot be read.
const FALLBACK_DISPLAY: Size = Size { w: 3840, h: 2160 };

/// Capture, encoder and sender (`mac::pipeline::Pipeline`).
pub trait Capture: Send + Sync + 'static {
    fn start(&self, size: Size, bitrate: u32, target: Arc<dyn FrameTarget>) -> Result<(), String>;
    fn resize(&self, size: Size, bitrate_cap: u32) -> Result<(), String>;
    fn stop(&self);
    fn request_keyframe(&self);
    fn set_bitrate(&self, bps: u32);
    /// Only content-free frames for a while.
    fn suspect(&self) -> bool;
    /// Seconds since the epoch of the last frame with content. A still screen delivers no
    /// frames, so this does not advance then; it is reported, never judged.
    fn last_capture_at(&self) -> Option<u64>;
}

/// Event injection (`mac::inject::Injector`).
pub trait Input: Send + Sync + 'static {
    fn handle(&self, message: InputMsg);
    fn release_all(&self);
    /// Types single-line text as key codes (the lock screen), Unicode for what they cannot type.
    fn type_keys(&self, text: &str);
}

/// What the system says (permissions, display, lock screen).
pub trait Platform: Send + Sync + 'static {
    fn screen_recording_granted(&self) -> bool;
    fn accessibility_granted(&self) -> bool;
    fn display_state(&self) -> DisplayState;
    fn screen_locked(&self) -> bool;
    fn native_pixels(&self) -> Option<Size>;
    /// Wakes the display (waiting a little for it) and keeps it awake until the returned
    /// guard is dropped (spec D3).
    fn wake_display(&self) -> Box<dyn Any + Send>;
}

pub type Accept =
    Box<dyn Fn(&str, PeerParams, Arc<dyn PeerHooks>) -> Result<(String, PeerHandle), SessionFailure> + Send + Sync>;

pub struct Parts {
    pub bind: IpAddr,
    pub platform: Box<dyn Platform>,
    /// The pasteboard and the console lock.
    pub board: Box<dyn Board>,
    pub capture: Box<dyn Capture>,
    pub input: Box<dyn Input>,
    pub accept: Accept,
}

/// What the slot keeps for the running session. Dropping it releases the wake lock.
struct SessionHandle {
    peer: PeerHandle,
    _wake: Box<dyn Any + Send>,
}
impl Closer for SessionHandle {
    fn close(&self) {
        // The slot closes a session only to replace it.
        self.peer.close_replaced();
    }
}

struct Core {
    parts: Parts,
    slot: Slot<SessionHandle>,
    /// Held only for the short steps that install a session or end one, never across anything
    /// slow. The slot's own lock is taken inside it, never the other way round.
    lifecycle: Mutex<()>,
    /// Serialises the capture's own start and stop (which can take many seconds), so they
    /// never overlap. Only the threads that start or stop the capture wait on it: answers,
    /// the peers' hooks and the slot do not. Holds whether the capture may be running.
    /// Taken before `lifecycle` or the slot, never while holding either.
    capture_on: Mutex<bool>,
    /// How often a session's ticker looks at the lock and the pasteboard (`clipboard::POLL`).
    poll: Duration,
}

impl Core {
    fn board(&self) -> &dyn Board {
        &*self.parts.board
    }

    fn lifecycle(&self) -> MutexGuard<'_, ()> {
        self.lifecycle.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

pub struct Sessions {
    core: Arc<Core>,
}

impl Sessions {
    pub fn new(parts: Parts) -> Sessions {
        Sessions::with_poll(parts, clipboard::POLL)
    }

    /// `new` with the clipboard ticker's period given, so a test need not wait 300 ms.
    fn with_poll(parts: Parts, poll: Duration) -> Sessions {
        Sessions {
            core: Arc::new(Core {
                parts,
                slot: Slot::default(),
                lifecycle: Mutex::new(()),
                capture_on: Mutex::new(false),
                poll,
            }),
        }
    }
}

/// One session's side of its peer. Every call is checked against the slot: once the session
/// has been replaced or has ended, it can touch nothing.
struct Hooks {
    core: Arc<Core>,
    /// The slot's number for this session; 0 until it is installed (nothing is current then).
    id: AtomicU64,
    controller: Mutex<BitrateController>,
    /// The display's pixels now: read when the session starts and again whenever the system
    /// stops the stream (a display that wakes up may change its mode a few seconds later).
    display_px: Mutex<Size>,
    /// The size the page last asked for, before it is fitted to the display.
    requested: Mutex<Size>,
    /// The stream size that request comes to on the display, for a capture that starts after the request.
    size: Mutex<Size>,
    /// When the capture was restarted after the system stopped it.
    restarts: Mutex<RestartBudget>,
    /// The clipboard sync's state. Only touched inside the slot's lock (or after the session is over).
    clip: Mutex<ClipState>,
    /// Set once the accepted peer is known, before the session is installed.
    peer: OnceLock<PeerHandle>,
    /// This session's hooks, for the ticker thread to hold weakly.
    me: Weak<Hooks>,
    /// Whether this session's ticker thread was started (one per session).
    ticking: AtomicBool,
    /// The number of the newest pointer or button message (`protocol::number`).
    newest: AtomicU64,
}

impl Hooks {
    fn id(&self) -> u64 {
        self.id.load(Relaxed)
    }

    /// Releases every key the page held down, and the clipboard sync's memory of them.
    fn release_held(&self) {
        self.core.slot.with_current(self.id(), || {
            self.clip().release();
            self.core.parts.input.release_all();
        });
    }

    fn clip(&self) -> MutexGuard<'_, ClipState> {
        self.clip.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Sends the page what the clipboard sync decided to say. A `lock` notice that could not be
    /// queued is announced again at the next tick: a lost one would bring back a stale paste.
    fn send(&self, clip: &mut ClipState, texts: Vec<String>) {
        let Some(peer) = self.peer.get() else { return };
        for text in texts {
            let is_lock = text == protocol::lock_notice(true) || text == protocol::lock_notice(false);
            if !peer.send_text(text) && is_lock {
                clip.forget_lock();
            }
        }
    }

    /// One poll of the lock and the pasteboard. False when this session is over (replaced,
    /// ended, or its peer gone), which ends the ticker.
    ///
    /// The pasteboard read runs between two short stretches under the slot's and the clip
    /// state's locks: a macOS paste-privacy alert can hold the read until the user answers it
    /// through the very view whose input needs those locks.
    fn tick(&self) -> bool {
        if !self.peer.get().is_some_and(PeerHandle::is_alive) {
            return false;
        }
        let Some(read) = self.core.slot.with_current(self.id(), || {
            let mut clip = self.clip();
            let step = clip.tick_begin(self.core.board());
            self.send(&mut clip, step.texts);
            step.read
        }) else {
            return false;
        };
        let Some(ticket) = read else { return true };
        let message = ClipState::read_for_page(self.core.board());
        // The session may have been replaced meanwhile; the state may have moved on (a stale
        // read is dropped by `tick_finish`).
        self.core
            .slot
            .with_current(self.id(), || {
                let mut clip = self.clip();
                let message = clip.tick_finish(ticket, message);
                self.send(&mut clip, message.into_iter().collect());
            })
            .is_some()
    }
}

/// The session's clipboard ticker: every `poll` until the session is over.
fn run_ticker(hooks: Weak<Hooks>, poll: Duration) {
    loop {
        std::thread::sleep(poll);
        let Some(hooks) = hooks.upgrade() else { return };
        if !hooks.tick() {
            return;
        }
    }
}

impl PeerHooks for Hooks {
    fn request_keyframe(&self) {
        self.core.slot.with_current(self.id(), || self.core.parts.capture.request_keyframe());
    }

    fn estimate(&self, bps: u64) {
        self.core.slot.with_current(self.id(), || {
            if let Some(next) = self.controller.lock().unwrap().on_estimate(bps) {
                self.core.parts.capture.set_bitrate(next);
            }
        });
    }

    fn input(&self, data: &[u8]) {
        // Runs inside the slot's lock: a take-over (and the release that follows it) waits
        // for this message, so a replaced session cannot leave a key down behind its release.
        self.core.slot.with_current(self.id(), || match protocol::parse(data) {
            Some(InputMsg::Size(requested)) => {
                *self.requested.lock().unwrap() = requested;
                let size = fit_to_display(requested, *self.display_px.lock().unwrap());
                let cap = bitrate_cap(size);
                *self.size.lock().unwrap() = size;
                if let Some(next) = self.controller.lock().unwrap().set_cap(cap) {
                    self.core.parts.capture.set_bitrate(next);
                }
                if let Err(e) = self.core.parts.capture.resize(size, cap) {
                    crate::log!("[session] resize failed: {e}");
                }
            }
            Some(InputMsg::Clipboard { text, concealed }) => {
                self.clip().inbound(self.core.board(), &text, concealed);
            }
            Some(InputMsg::ClipboardWatch(on)) => self.clip().watch(self.core.board(), on),
            Some(InputMsg::Key { key, down }) => {
                let mut clip = self.clip();
                let decision = clip.on_key(self.core.board(), key, down);
                // Typing happens here, under the lock that made the decision: the lock state
                // cannot change between deciding to type and typing.
                match decision.act {
                    KeyAct::Inject => self.core.parts.input.handle(InputMsg::Key { key, down }),
                    KeyAct::Swallow => {}
                    KeyAct::Type(text) => self.core.parts.input.type_keys(&text),
                }
                self.send(&mut clip, decision.notice.into_iter().collect());
            }
            Some(InputMsg::Release) => {
                self.clip().release();
                self.core.parts.input.handle(InputMsg::Release);
            }
            Some(message @ (InputMsg::Pointer { .. } | InputMsg::Button { .. })) => {
                let number = protocol::number(data);
                let newest = self.newest.fetch_max(number.unwrap_or(0), Relaxed);
                // A button is never dropped: it comes over the channel that loses nothing.
                let late = number.is_some_and(|n| n <= newest) && matches!(message, InputMsg::Pointer { .. });
                if !late {
                    self.core.parts.input.handle(message);
                }
            }
            Some(message) => self.core.parts.input.handle(message),
            None => {
                if data.len() > protocol::MAX_TEXT_MESSAGE {
                    crate::log!("[clipboard] dropped message ({} bytes)", data.len());
                }
            }
        });
    }

    fn input_closed(&self) {
        self.release_held();
    }

    fn channel_open(&self) {
        // The channel is open now: the first tick's `lock` notice is the first thing the page
        // hears (a text sent before this would have been dropped). A reopened channel is told again.
        self.core.slot.with_current(self.id(), || self.clip().forget_lock());
        self.tick();
        if !self.ticking.swap(true, Relaxed) {
            let (hooks, poll) = (self.me.clone(), self.core.poll);
            std::thread::spawn(move || run_ticker(hooks, poll));
        }
    }

    fn silent(&self) {
        self.release_held();
    }

    fn closed(&self) {
        let core = &self.core;
        // Whatever text this session held goes with it, replaced or not (the state is its own).
        self.clip().end();
        // A replaced session's late end is a no-op: its keys were released when it was
        // replaced, and the capture belongs to the session that replaced it.
        let ended = {
            let _life = core.lifecycle();
            let ended = core.slot.finished(self.id());
            if ended {
                core.parts.input.release_all();
            }
            ended
        };
        if ended {
            // Waits behind a capture start that is still running, then stops what it started.
            let mut on = core.capture_on.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            stop_if_idle(core, &mut on);
        }
    }
}

impl Backend for Sessions {
    fn status(&self) -> Status {
        let parts = &self.core.parts;
        Status {
            screen: screen_of(parts.platform.screen_recording_granted(), parts.capture.suspect()),
            accessibility: if parts.platform.accessibility_granted() {
                Accessibility::Granted
            } else {
                Accessibility::Denied
            },
            display: parts.platform.display_state(),
            locked: parts.platform.screen_locked(),
            last_capture_at: parts.capture.last_capture_at(),
            version: VERSION,
        }
    }

    fn copy_files(&self, files: &[PathBuf]) -> bool {
        self.core.board().write_files(files)
    }

    fn start_session(&self, request: SessionRequest) -> Result<String, SessionFailure> {
        let core = &self.core;
        let parts = &core.parts;
        // Only a missing permission refuses. A black-frame suspicion and a stale `lastCaptureAt`
        // do not: a session is how they are cleared.
        self.status().gate().map_err(SessionFailure::Gate)?;
        let wake = parts.platform.wake_display();
        let display_px = parts.platform.native_pixels().unwrap_or(FALLBACK_DISPLAY);
        let size = fit_to_display(request.size, display_px);
        let cap = bitrate_cap(size);
        let controller = BitrateController::new(cap);
        let params = PeerParams { bind_ip: parts.bind, initial_bitrate: controller.current(), desired_bitrate: cap };
        let hooks = Arc::new_cyclic(|me| Hooks {
            core: core.clone(),
            id: AtomicU64::new(0),
            controller: Mutex::new(controller),
            display_px: Mutex::new(display_px),
            requested: Mutex::new(request.size),
            size: Mutex::new(size),
            restarts: Mutex::new(RestartBudget::default()),
            clip: Mutex::new(ClipState::new()),
            peer: OnceLock::new(),
            me: me.clone(),
            ticking: AtomicBool::new(false),
            newest: AtomicU64::new(0),
        });
        // The offer is accepted before anything else changes: a bad offer must not end a good session.
        let (answer, peer) = (parts.accept)(&request.sdp, params, hooks.clone())?;
        // Known before the session is installed, so no hook can find it missing.
        let _ = hooks.peer.set(peer.clone());
        {
            let _life = core.lifecycle();
            // The previous session's peer is closed by the take-over; what it still held down is
            // released here, once, and its late `closed()` will find it is no longer current.
            let id = core.slot.take_over(SessionHandle { peer: peer.clone(), _wake: wake });
            hooks.id.store(id, Relaxed);
            parts.input.release_all();
        }
        // The answer goes out now. Capture start-up (which can take a while the first time)
        // must not eat into the gateway's 10 s; the encoder opens with a keyframe when it starts.
        let (core, id) = (core.clone(), hooks.id());
        std::thread::spawn(move || begin_capture(&core, &hooks, id, &peer));
        Ok(answer)
    }
}

#[cfg(test)]
mod tests;
