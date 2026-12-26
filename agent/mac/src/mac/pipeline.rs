//! Capture -> encoder -> peer, running only while a session exists. Ported from the
//! spike's `main.rs` (frame callback, keepalive thread); new: it can be started, resized,
//! re-targeted at another peer and stopped, the encoder follows the size of the frames it
//! receives, and it tracks black frames for the status.
use super::capture::{self, CaptureConfig, StartFn, Stream};
use super::encoder::{Config as EncoderConfig, Encoder, FrameSink};
use super::ffi::*;
use super::scale::Scaler;
use super::system;
use crate::black::{luma_is_black, BlackWatch};
use crate::frame::FrameTarget;
use crate::keepalive::{should_resubmit, Ages};
use crate::retry::RetryGate;
use crate::size::{bitrate_cap, fps_for, needs_scale, Size};
use crate::stats::{Counters, StatsReport};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering::Relaxed};
use std::sync::{Arc, Mutex};
use std::thread::Thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// One of these stays with the pipeline (`LastFrame`).
const QUEUE_DEPTH: isize = 4;
/// How often the keepalive thread looks, and how often while a frame waits for room to go out.
const LOOK_EVERY: Duration = Duration::from_millis(10);
const LOOK_WHILE_HELD: Duration = Duration::from_millis(2);

/// The last captured frame, as it came and as it is shown (scaled to the stream, or the same).
struct LastFrame {
    captured: PixBuf,
    shown: PixBuf,
    at: Instant,
}

#[derive(Clone, Copy)]
struct Plan {
    size: Size,
    fps: u32,
    bitrate: u32,
}

struct Inner {
    source: StartFn,
    encoder: Mutex<Option<Encoder>>,
    /// Paces attempts to create an encoder session after one failed.
    encoder_gate: Mutex<RetryGate>,
    last_frame: Mutex<Option<LastFrame>>,
    /// Created with the first frame that needs scaling.
    scaler: Mutex<Option<Scaler>>,
    scale_failures: AtomicU64,
    last_submit: Mutex<Instant>,
    /// The size of the last frame that left the encoder.
    last_bytes: AtomicUsize,
    /// The last captured frame was held back because the target was behind.
    held: AtomicBool,
    /// The keepalive thread, to be woken when a frame is held back.
    keepalive: Mutex<Option<Thread>>,
    sink: Arc<Mutex<Option<Arc<dyn FrameTarget>>>>,
    capture: Mutex<Option<Box<dyn Stream>>>,
    running: AtomicBool,
    plan: Mutex<Plan>,
    black: Mutex<BlackWatch>,
    /// Bumped by every start, so a keepalive thread of an earlier run ends even when the
    /// pipeline is running again by the time it looks.
    epoch: AtomicU64,
    last_content_secs: AtomicU64,
    sent: Counters,
}

#[derive(Clone)]
pub struct Pipeline {
    inner: Arc<Inner>,
}

impl Default for Pipeline {
    fn default() -> Self {
        Pipeline::from_source(Arc::new(capture::start))
    }
}

impl Pipeline {
    /// A pipeline fed by `source` in place of ScreenCaptureKit.
    pub fn from_source(source: StartFn) -> Self {
        let now = Instant::now();
        Pipeline {
            inner: Arc::new(Inner {
                source,
                encoder: Mutex::new(None),
                encoder_gate: Mutex::new(RetryGate::default()),
                last_frame: Mutex::new(None),
                scaler: Mutex::new(None),
                scale_failures: AtomicU64::new(0),
                last_submit: Mutex::new(now),
                last_bytes: AtomicUsize::new(0),
                held: AtomicBool::new(false),
                keepalive: Mutex::new(None),
                sink: Arc::new(Mutex::new(None)),
                capture: Mutex::new(None),
                running: AtomicBool::new(false),
                plan: Mutex::new(Plan {
                    size: Size { w: 1920, h: 1080 },
                    fps: 60,
                    bitrate: bitrate_cap(Size { w: 1920, h: 1080 }),
                }),
                black: Mutex::new(BlackWatch::default()),
                epoch: AtomicU64::new(0),
                last_content_secs: AtomicU64::new(0),
                sent: Counters::default(),
            }),
        }
    }

    /// Starts capturing at `size`, or re-targets a running capture at `target` and the new size.
    pub fn start(&self, size: Size, bitrate: u32, target: Arc<dyn FrameTarget>) -> Result<(), String> {
        let inner = &self.inner;
        *inner.plan.lock().unwrap() = Plan { size, fps: fps_for(size, system::refresh_rate()), bitrate };
        *inner.sink.lock().unwrap() = Some(target);
        if inner.running.load(Relaxed) {
            self.apply_plan()?;
            self.set_bitrate(bitrate);
            self.request_keyframe();
            return Ok(());
        }
        inner.black.lock().unwrap().begin();
        // Bumped first, so a keepalive thread of an earlier run stops submitting at once.
        let epoch = inner.epoch.fetch_add(1, Relaxed) + 1;
        // Nothing of an earlier session may be repeated into this one.
        *inner.last_frame.lock().unwrap() = None;
        inner.encoder_gate.lock().unwrap().succeeded(); // a new run starts with a clean slate
        let config = Self::capture_config(&inner.plan.lock().unwrap());
        // A stream the system stopped is still held here (its session ended with it): let it go.
        let stale = inner.capture.lock().unwrap().take();
        if let Some(stale) = stale {
            stale.stop();
        }
        let me = self.clone();
        let on_frame: capture::FrameFn = Arc::new(move |pixel_buffer, at| me.on_frame(pixel_buffer, at));
        let me = self.clone();
        let on_stop: capture::StopFn = Arc::new(move || me.on_stream_stopped(epoch));
        inner.running.store(true, Relaxed);
        let capture = match (inner.source)(config, on_frame, on_stop) {
            Ok(capture) => capture,
            Err(e) => {
                inner.running.store(false, Relaxed);
                self.end_black_watch();
                *inner.sink.lock().unwrap() = None;
                return Err(e);
            }
        };
        *inner.capture.lock().unwrap() = Some(capture);
        let me = self.clone();
        let keepalive = std::thread::spawn(move || me.keepalive_loop(epoch));
        *inner.keepalive.lock().unwrap() = Some(keepalive.thread().clone());
        Ok(())
    }

    /// A new stream size (the page's `size` message).
    pub fn resize(&self, size: Size, bitrate_cap: u32) -> Result<(), String> {
        {
            let mut plan = self.inner.plan.lock().unwrap();
            plan.size = size;
            plan.fps = fps_for(size, system::refresh_rate());
            plan.bitrate = plan.bitrate.min(bitrate_cap);
        }
        self.apply_plan()
    }

    fn apply_plan(&self) -> Result<(), String> {
        let config = Self::capture_config(&self.inner.plan.lock().unwrap());
        let updated = match self.inner.capture.lock().unwrap().as_ref() {
            Some(capture) => capture.update(&config),
            None => Ok(()),
        };
        self.rescale_last();
        updated
    }

    /// Shows the last captured frame at the size that is wanted now: a still screen brings no other.
    fn rescale_last(&self) {
        let last = |frame: &LastFrame| (PixBuf::retain(frame.captured.0), frame.at);
        let Some((captured, at)) = self.inner.last_frame.lock().unwrap().as_ref().map(last) else { return };
        let shown = self.scaled(captured.0).unwrap_or_else(|| PixBuf::retain(captured.0));
        if let Some(frame) = self.inner.last_frame.lock().unwrap().as_mut().filter(|frame| frame.at == at) {
            frame.shown = shown;
        }
        self.hold();
    }

    /// Leaves the last frame to the keepalive thread, which sends it as soon as there is room.
    fn hold(&self) {
        self.inner.held.store(true, Relaxed);
        if let Some(thread) = self.inner.keepalive.lock().unwrap().as_ref() {
            thread.unpark();
        }
    }

    fn capture_config(plan: &Plan) -> CaptureConfig {
        CaptureConfig {
            width: plan.size.w as usize,
            height: plan.size.h as usize,
            fps: plan.fps as i32,
            queue_depth: QUEUE_DEPTH,
        }
    }

    pub fn stop(&self) {
        let inner = &self.inner;
        inner.running.store(false, Relaxed);
        *inner.sink.lock().unwrap() = None;
        let capture = inner.capture.lock().unwrap().take();
        if let Some(capture) = capture {
            capture.stop(); // consumes the stream, which releases the frame callback
        }
        // After the stream is gone, so no frame of this session can add evidence to the next.
        self.end_black_watch();
        *inner.encoder.lock().unwrap() = None;
        *inner.last_frame.lock().unwrap() = None;
        *inner.scaler.lock().unwrap() = None;
    }

    /// Ends the evidence of this run; a suspect verdict is kept unless the screen is locked now.
    fn end_black_watch(&self) {
        self.inner.black.lock().unwrap().end(Instant::now(), system::screen_locked());
    }

    /// The system stopped the stream of run `epoch` by itself (not through `stop`): the picture
    /// would freeze while the keepalive repeated the last frame, so the pipeline fails, the
    /// status learns of it and the target is told. The session restarts the capture for the same
    /// peer (a new run, through `start`) or, when it cannot, closes the peer (the page shows its
    /// ended card).
    fn on_stream_stopped(&self, epoch: u64) {
        let inner = &self.inner;
        if inner.epoch.load(Relaxed) != epoch || !inner.running.swap(false, Relaxed) {
            return; // a stop we asked for, or an earlier run's
        }
        let screen = inner.black.lock().unwrap().stream_stopped(system::screen_recording_granted());
        crate::log!("[pipeline] the system stopped the capture stream; the screen now reads {screen:?}");
        let target = inner.sink.lock().unwrap().clone();
        if let Some(target) = target {
            target.stream_stopped();
        }
    }

    pub fn request_keyframe(&self) {
        if let Some(encoder) = self.inner.encoder.lock().unwrap().as_ref() {
            encoder.request_keyframe();
        }
    }

    pub fn set_bitrate(&self, bps: u32) {
        self.inner.plan.lock().unwrap().bitrate = bps;
        if let Some(encoder) = self.inner.encoder.lock().unwrap().as_mut() {
            encoder.set_bitrate(bps as i32);
        }
    }

    /// Only content-free frames for a while (the status' "suspect").
    pub fn suspect(&self) -> bool {
        self.inner.black.lock().unwrap().suspect(Instant::now())
    }

    /// Seconds since the epoch of the last captured frame that had content.
    pub fn last_capture_at(&self) -> Option<u64> {
        match self.inner.last_content_secs.load(Relaxed) {
            0 => None,
            secs => Some(secs),
        }
    }

    fn frame_sink(&self) -> FrameSink {
        let inner = self.inner.clone();
        Arc::new(move |frame| {
            let bytes = frame.data.len() as u64;
            inner.last_bytes.store(frame.data.len(), Relaxed);
            if let Some(peer) = inner.sink.lock().unwrap().as_ref() {
                if peer.send_frame(frame) {
                    inner.sent.sent(bytes);
                }
            }
        })
    }

    /// The frame at the stream size: `pixel_buffer` scaled down when the capture is larger (it
    /// is the display's real pixels, see `size::capture_size`), else `None`. When scaling
    /// fails the frame goes on unscaled (the encoder follows its size) and one line in 600 is logged.
    fn scaled(&self, pixel_buffer: CVPixelBufferRef) -> Option<PixBuf> {
        let inner = &self.inner;
        let frame = unsafe {
            Size { w: CVPixelBufferGetWidth(pixel_buffer) as u32, h: CVPixelBufferGetHeight(pixel_buffer) as u32 }
        };
        let target = inner.plan.lock().unwrap().size;
        if !needs_scale(frame, target) {
            return None;
        }
        let mut scaler = inner.scaler.lock().unwrap();
        let result = match scaler.as_mut() {
            Some(scaler) => scaler.scale(pixel_buffer, target),
            None => Scaler::new().and_then(|mut new| {
                let out = new.scale(pixel_buffer, target);
                *scaler = Some(new);
                out
            }),
        };
        match result {
            Ok(out) => Some(out),
            Err(e) => {
                if inner.scale_failures.fetch_add(1, Relaxed) % 600 == 0 {
                    crate::log!("[pipeline] scaling {}x{} to {}x{}: {e}", frame.w, frame.h, target.w, target.h);
                }
                None
            }
        }
    }

    /// Runs on ScreenCaptureKit's queue for every delivered frame.
    fn on_frame(&self, captured: CVPixelBufferRef, at: Instant) {
        let inner = &self.inner;
        if !inner.running.load(Relaxed) {
            return; // a late frame of a stream that is being stopped
        }
        let scaled = self.scaled(captured);
        let pixel_buffer = scaled.as_ref().map_or(captured, |p| p.0);
        // 1. Black-frame detection, before the buffer goes to the encoder (locking it after
        //    the submit waits for the encoder to let go of it).
        if inner.black.lock().unwrap().frame(at, || Self::is_black(pixel_buffer)) == Some(false) {
            let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
            inner.last_content_secs.store(now, Relaxed);
        }
        // 2. Keep the frame for the keepalive thread, then encode it.
        *inner.last_frame.lock().unwrap() =
            Some(LastFrame { captured: PixBuf::retain(captured), shown: PixBuf::retain(pixel_buffer), at });
        // 3. Unless too much is waiting to go out already: the keepalive thread then encodes
        //    whatever is on the screen as soon as there is room.
        if self.behind() {
            self.hold();
        } else {
            inner.held.store(false, Relaxed);
            self.submit(pixel_buffer, None);
        }
    }

    fn behind(&self) -> bool {
        self.inner.sink.lock().unwrap().as_ref().is_some_and(|target| target.behind())
    }

    fn is_black(pixel_buffer: CVPixelBufferRef) -> bool {
        unsafe {
            if CVPixelBufferLockBaseAddress(pixel_buffer, 1) != 0 {
                return false; // cannot tell: not suspicious
            }
            let base = CVPixelBufferGetBaseAddressOfPlane(pixel_buffer, 0);
            let (w, h) = (CVPixelBufferGetWidth(pixel_buffer), CVPixelBufferGetHeight(pixel_buffer));
            let stride = CVPixelBufferGetBytesPerRowOfPlane(pixel_buffer, 0);
            let black = if base.is_null() {
                false
            } else {
                luma_is_black(std::slice::from_raw_parts(base, stride * h), w, h, stride)
            };
            CVPixelBufferUnlockBaseAddress(pixel_buffer, 1);
            black
        }
    }

    /// Encodes `pixel_buffer`, first making sure the encoder has the buffer's size. A
    /// keepalive thread passes its epoch, so one of an earlier run cannot submit after a restart,
    /// and when its frame was captured: with a newer one there the picture would jump back.
    fn submit(&self, pixel_buffer: CVPixelBufferRef, repeat: Option<(u64, Instant)>) {
        let inner = &self.inner;
        let (w, h) =
            unsafe { (CVPixelBufferGetWidth(pixel_buffer) as i32, CVPixelBufferGetHeight(pixel_buffer) as i32) };
        let mut encoder = inner.encoder.lock().unwrap();
        let newest = || inner.last_frame.lock().unwrap().as_ref().map(|frame| frame.at);
        let stale = |(epoch, at)| epoch != inner.epoch.load(Relaxed) || newest() != Some(at);
        if !inner.running.load(Relaxed) || repeat.is_some_and(stale) {
            return; // stopped, restarted or overtaken meanwhile; `stop` clears the encoder under this lock
        }
        if encoder.as_ref().map(|e| (e.width(), e.height())) != Some((w, h)) {
            // After a failure nothing is retried for a while, so a broken encoder costs one log
            // line per window and not one per captured frame.
            if !inner.encoder_gate.lock().unwrap().ready(Instant::now()) {
                return;
            }
            let plan = *inner.plan.lock().unwrap();
            let config = EncoderConfig { width: w, height: h, fps: plan.fps as i32, bitrate_bps: plan.bitrate as i32 };
            match Encoder::new(config, self.frame_sink()) {
                Ok(new) => {
                    inner.encoder_gate.lock().unwrap().succeeded();
                    *encoder = Some(new); // starts with a keyframe request
                }
                Err(e) => {
                    inner.encoder_gate.lock().unwrap().failed(Instant::now());
                    crate::log!("[pipeline] encoder: {e}");
                    return;
                }
            }
        }
        if let Some(encoder) = encoder.as_mut() {
            encoder.encode(pixel_buffer);
        }
        *inner.last_submit.lock().unwrap() = Instant::now();
    }

    /// ScreenCaptureKit only delivers a frame when the screen changes: repeat the last one
    /// when a keyframe is pending, to sharpen a picture that has just come to rest, and as a
    /// low-rate keepalive on a still screen (`keepalive`). A frame that was held back goes out here.
    fn keepalive_loop(&self, epoch: u64) {
        crate::priority::interactive();
        let inner = &self.inner;
        // The counters run across sessions: start from their current values, not from zero.
        let mut report = StatsReport::begin(Instant::now(), &inner.sent);
        // The captured frame that was repeated last, by the time of its capture.
        let mut repeated = None;
        while inner.running.load(Relaxed) && inner.epoch.load(Relaxed) == epoch {
            let waiting = inner.held.load(Relaxed);
            std::thread::park_timeout(if waiting { LOOK_WHILE_HELD } else { LOOK_EVERY });
            // Taken before the frame is looked at: the frame that was held back is then in it.
            let held = inner.held.swap(false, Relaxed);
            let snapshot =
                inner.last_frame.lock().unwrap().as_ref().map(|frame| (PixBuf::retain(frame.shown.0), frame.at));
            let Some((pixel_buffer, captured)) = snapshot else { continue };
            let pending = inner.encoder.lock().unwrap().as_ref().map(|e| e.keyframe_pending()).unwrap_or(false);
            let ages = Ages {
                since_capture: captured.elapsed(),
                since_submit: inner.last_submit.lock().unwrap().elapsed(),
                keyframe_pending: pending,
                repeated: repeated == Some(captured),
                last_bytes: inner.last_bytes.load(Relaxed),
            };
            if held || should_resubmit(&ages) {
                if self.behind() {
                    inner.held.fetch_or(held, Relaxed);
                } else {
                    repeated = (!held).then_some(captured);
                    self.submit(pixel_buffer.0, Some((epoch, captured)));
                }
            }
            // One line a minute while someone watches, never per frame.
            if let Some(line) = report.poll(Instant::now(), &inner.sent) {
                crate::log!("{line}");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::frame::EncodedFrame;
    use std::sync::mpsc::channel;

    /// A screen on which nothing moves: it delivers what the test hands it.
    struct Still;
    impl Stream for Still {
        fn update(&self, _: &CaptureConfig) -> Result<(), String> {
            Ok(())
        }
        fn stop(self: Box<Self>) {}
    }
    struct Viewer;
    impl FrameTarget for Viewer {
        fn send_frame(&self, _: EncodedFrame) -> bool {
            true
        }
        fn behind(&self) -> bool {
            false
        }
        fn stream_stopped(&self) {}
    }

    fn encodes_at(pipeline: &Pipeline, w: i32, h: i32) -> bool {
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            let size = pipeline.inner.encoder.lock().unwrap().as_ref().map(|e| (e.width(), e.height()));
            if size == Some((w, h)) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        false
    }

    #[test]
    fn a_resize_over_a_still_screen_shows_the_last_picture_at_the_new_size() {
        let (tx, rx) = channel();
        let tx = Mutex::new(tx);
        let pipeline = Pipeline::from_source(Arc::new(move |_, on_frame, _| {
            tx.lock().unwrap().send(on_frame).unwrap();
            Ok(Box::new(Still) as Box<dyn Stream>)
        }));
        let start = Size { w: 1280, h: 720 };
        pipeline.start(start, bitrate_cap(start), Arc::new(Viewer)).unwrap();
        let on_frame = rx.recv().unwrap();
        let mut screen: CVPixelBufferRef = std::ptr::null();
        let attrs = cf_dict(&[(unsafe { kCVPixelBufferIOSurfacePropertiesKey }, cf_dict(&[]).0)]);
        assert_eq!(unsafe { CVPixelBufferCreate(std::ptr::null(), 1920, 1080, 0x34323076, attrs.0, &mut screen) }, 0);
        let screen = PixBuf(screen);
        on_frame(screen.0, Instant::now());
        assert!(encodes_at(&pipeline, 1280, 720));
        for (w, h) in [(960, 540), (1920, 1080)] {
            let size = Size { w, h };
            pipeline.resize(size, bitrate_cap(size)).unwrap();
            assert!(encodes_at(&pipeline, w as i32, h as i32), "{w}x{h}");
        }
        pipeline.stop();
    }
}
