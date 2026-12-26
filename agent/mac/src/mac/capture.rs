//! ScreenCaptureKit capture of the main display. Ported from the spike's `capture.rs`;
//! changes: the cursor is not captured (the page draws the viewer's own pointer, spec D4),
//! the stream can be reconfigured and stopped, and `start` returns a handle instead of
//! parking its thread for ever.
use super::ffi::*;
use crate::size::{capture_size, Size};
use block2::RcBlock;
use dispatch2::{DispatchQoS, DispatchQueue, DispatchQueueAttr};
use objc2::rc::Retained;
use objc2::runtime::ProtocolObject;
use objc2::{define_class, msg_send, AllocAnyThread, DefinedClass};
use objc2_core_media::{CMSampleBuffer, CMTime, CMTimeFlags};
use objc2_foundation::{NSArray, NSError, NSObject, NSObjectProtocol};
use objc2_screen_capture_kit::{
    SCContentFilter, SCShareableContent, SCStream, SCStreamConfiguration, SCStreamDelegate, SCStreamOutput,
    SCStreamOutputType, SCWindow,
};
use std::ffi::c_void;
use std::sync::mpsc::channel;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// `width` and `height` are the stream size; the frames delivered may be larger (the display's
/// pixels) and are scaled by the pipeline.
#[derive(Clone, Copy)]
pub struct CaptureConfig {
    pub width: usize,
    pub height: usize,
    pub fps: i32,
    pub queue_depth: isize,
}

pub type FrameFn = Arc<dyn Fn(CVPixelBufferRef, Instant) + Send + Sync>;

/// Called when the system stops the stream by itself (display sleep, a display mode change,
/// permission revoked, the periodic re-check, "Stop sharing"): never for a stop this code asked
/// for. The session then restarts the capture (up to 3 times in 60 s) or, when it cannot, ends.
pub type StopFn = Arc<dyn Fn() + Send + Sync>;

struct Ivars {
    on_frame: FrameFn,
    on_stop: StopFn,
}

define_class!(
    #[unsafe(super(NSObject))]
    #[name = "GomeRemoteStreamOutput"]
    #[ivars = Ivars]
    struct StreamOutput;

    unsafe impl NSObjectProtocol for StreamOutput {}

    unsafe impl SCStreamOutput for StreamOutput {
        #[unsafe(method(stream:didOutputSampleBuffer:ofType:))]
        unsafe fn did_output(&self, _stream: &SCStream, sample: &CMSampleBuffer, kind: SCStreamOutputType) {
            if kind != SCStreamOutputType::Screen {
                return;
            }
            let sample = sample as *const CMSampleBuffer as *const c_void;
            let image = unsafe { CMSampleBufferGetImageBuffer(sample) };
            if image.is_null() {
                return; // a status-only sample (idle, paused)
            }
            (self.ivars().on_frame)(image, Instant::now());
        }
    }

    unsafe impl SCStreamDelegate for StreamOutput {
        #[unsafe(method(stream:didStopWithError:))]
        unsafe fn did_stop(&self, _stream: &SCStream, error: &NSError) {
            crate::log!(
                "[capture] stopped by the system: {} (domain {}, code {})",
                error.localizedDescription(),
                error.domain(),
                error.code()
            );
            (self.ivars().on_stop)();
        }
    }
);

struct SendBox<T>(T);
unsafe impl<T> Send for SendBox<T> {}

fn describe(error: *mut NSError) -> String {
    if error.is_null() {
        "unknown".into()
    } else {
        let error = unsafe { &*error };
        format!("{} (domain {}, code {})", error.localizedDescription(), error.domain(), error.code())
    }
}

/// A running source of frames. The agent's is ScreenCaptureKit (`Capture`); `examples/stream_bench.rs`
/// plugs in a synthetic screen, which needs no permission.
pub trait Stream: Send + Sync {
    /// Changes the size and rate of the running stream.
    fn update(&self, cfg: &CaptureConfig) -> Result<(), String>;
    fn stop(self: Box<Self>);
}

pub type StartFn = Arc<dyn Fn(CaptureConfig, FrameFn, StopFn) -> Result<Box<dyn Stream>, String> + Send + Sync>;

/// A running capture. Dropping it without `stop` leaves the stream running.
pub struct Capture {
    stream: Retained<SCStream>,
    /// What ScreenCaptureKit was last given.
    applied: Mutex<Request>,
    _output: Retained<StreamOutput>,
    _queue: dispatch2::DispatchRetained<DispatchQueue>,
    display_is_main: bool,
}
unsafe impl Send for Capture {}
unsafe impl Sync for Capture {}

/// The part of the configuration that changes: the size of the captured frames and their rate.
type Request = (Size, i32);

fn request(cfg: &CaptureConfig) -> Request {
    // Smaller than the display: capture its real pixels, the pipeline scales (size::capture_size).
    let stream = Size { w: cfg.width as u32, h: cfg.height as u32 };
    (capture_size(stream, super::system::native_pixels()), cfg.fps)
}

fn configuration(cfg: &CaptureConfig, (captured, fps): Request) -> Retained<SCStreamConfiguration> {
    unsafe {
        let conf = SCStreamConfiguration::new();
        conf.setWidth(captured.w as usize);
        conf.setHeight(captured.h as usize);
        // A tenth under the interval: a refresh that comes a little early is not passed over.
        let interval = CMTime { value: 9, timescale: fps * 10, flags: CMTimeFlags::Valid, epoch: 0 };
        conf.setMinimumFrameInterval(interval);
        conf.setPixelFormat(0x34323076); // '420v' NV12, video range
        conf.setShowsCursor(false);
        conf.setQueueDepth(cfg.queue_depth);
        conf
    }
}

/// The configuration fields that decide what the pixels look like, read back from the object
/// ScreenCaptureKit was given (for the log). Only properties that every supported macOS (14 and
/// later) has are read: a selector missing on an older system would crash the log line.
fn describe_configuration(conf: &SCStreamConfiguration) -> String {
    unsafe {
        format!(
            "[size {}x{} scalesToFit {} pixelFormat {:#x}]",
            conf.width(),
            conf.height(),
            conf.scalesToFit(),
            conf.pixelFormat()
        )
    }
}

/// Starts capturing the main display. Blocks until ScreenCaptureKit answers (20 s at most).
/// The error text is what ScreenCaptureKit said, for the log only.
pub fn start(cfg: CaptureConfig, on_frame: FrameFn, on_stop: StopFn) -> Result<Box<dyn Stream>, String> {
    let (tx, rx) = channel::<Result<SendBox<Retained<SCShareableContent>>, String>>();
    let handler = RcBlock::new(move |content: *mut SCShareableContent, error: *mut NSError| {
        if content.is_null() {
            let _ = tx.send(Err(describe(error)));
        } else {
            let content = unsafe { Retained::retain(content) }.unwrap();
            let _ = tx.send(Ok(SendBox(content)));
        }
    });
    unsafe { SCShareableContent::getShareableContentWithCompletionHandler(&handler) };
    let content = match rx.recv_timeout(Duration::from_secs(20)) {
        Ok(Ok(content)) => content.0,
        Ok(Err(e)) => return Err(format!("SCShareableContent: {e}")),
        Err(e) => return Err(format!("SCShareableContent: {e}")),
    };
    unsafe {
        let displays = content.displays();
        let main_id = CGMainDisplayID();
        let chosen = displays.iter().find(|d| d.displayID() == main_id);
        let display_is_main = chosen.is_some();
        let Some(display) = chosen.or_else(|| displays.firstObject()) else {
            return Err("no displays in SCShareableContent".into());
        };
        let excluded: Retained<NSArray<SCWindow>> = NSArray::new();
        let filter = SCContentFilter::initWithDisplay_excludingWindows(SCContentFilter::alloc(), &display, &excluded);
        let output = StreamOutput::alloc().set_ivars(Ivars { on_frame, on_stop });
        let output: Retained<StreamOutput> = msg_send![super(output), init];
        let wanted = request(&cfg);
        let conf = configuration(&cfg, wanted);
        let stream = SCStream::initWithFilter_configuration_delegate(
            SCStream::alloc(),
            &filter,
            &conf,
            Some(ProtocolObject::from_ref(&*output)),
        );
        let first = DispatchQueueAttr::with_qos_class(None, DispatchQoS::UserInteractive, 0);
        let queue = DispatchQueue::new("net.gome.remote-agent.capture", Some(&first));
        stream
            .addStreamOutput_type_sampleHandlerQueue_error(
                ProtocolObject::from_ref(&*output),
                SCStreamOutputType::Screen,
                Some(&queue),
            )
            .map_err(|e| format!("addStreamOutput: {}", e.localizedDescription()))?;
        let (started_tx, started_rx) = channel::<Result<(), String>>();
        let started = RcBlock::new(move |error: *mut NSError| {
            let _ = started_tx.send(if error.is_null() { Ok(()) } else { Err(describe(error)) });
        });
        stream.startCaptureWithCompletionHandler(Some(&started));
        let capture =
            Box::new(Capture { stream, applied: Mutex::new(wanted), _output: output, _queue: queue, display_is_main });
        match started_rx.recv_timeout(Duration::from_secs(20)) {
            Ok(Ok(())) => {}
            Ok(Err(e)) => {
                capture.stop();
                return Err(format!("startCapture: {e}"));
            }
            Err(e) => {
                // It may still start after the timeout: make sure it ends.
                capture.stop();
                return Err(format!("startCapture: {e}"));
            }
        }
        crate::log!("[capture] started {}x{}@{} {}", cfg.width, cfg.height, cfg.fps, describe_configuration(&conf));
        Ok(capture)
    }
}

impl Stream for Capture {
    fn update(&self, cfg: &CaptureConfig) -> Result<(), String> {
        let wanted = request(cfg);
        let mut applied = self.applied.lock().unwrap();
        if *applied == wanted {
            return Ok(()); // only the pipeline's scaling changes, and nobody has to wait for that
        }
        let (tx, rx) = channel::<Result<(), String>>();
        let done = RcBlock::new(move |error: *mut NSError| {
            let _ = tx.send(if error.is_null() { Ok(()) } else { Err(describe(error)) });
        });
        unsafe { self.stream.updateConfiguration_completionHandler(&configuration(cfg, wanted), Some(&done)) };
        rx.recv_timeout(Duration::from_secs(5)).map_err(|e| format!("updateConfiguration: {e}"))??;
        *applied = wanted;
        Ok(())
    }

    fn stop(self: Box<Self>) {
        let (tx, rx) = channel::<()>();
        let done = RcBlock::new(move |_error: *mut NSError| {
            let _ = tx.send(());
        });
        unsafe { self.stream.stopCaptureWithCompletionHandler(Some(&done)) };
        let _ = rx.recv_timeout(Duration::from_secs(5));
        crate::log!("[capture] stopped (main display: {})", self.display_is_main);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use objc2::sel;
    use std::sync::atomic::{AtomicBool, Ordering::SeqCst};

    /// The class registers as both a stream output and a stream delegate, and answers the
    /// delegate's stop selector (the stop path itself needs a live stream and a grant).
    #[test]
    fn the_stream_object_is_registered_as_output_and_delegate() {
        let stopped = Arc::new(AtomicBool::new(false));
        let flag = stopped.clone();
        let ivars = Ivars { on_frame: Arc::new(|_, _| {}), on_stop: Arc::new(move || flag.store(true, SeqCst)) };
        let output: Retained<StreamOutput> = unsafe { msg_send![super(StreamOutput::alloc().set_ivars(ivars)), init] };
        let _delegate: &ProtocolObject<dyn SCStreamDelegate> = ProtocolObject::from_ref(&*output);
        let _out: &ProtocolObject<dyn SCStreamOutput> = ProtocolObject::from_ref(&*output);
        let responds: bool = unsafe { msg_send![&*output, respondsToSelector: sel!(stream:didStopWithError:)] };
        assert!(responds);
        (output.ivars().on_stop)();
        assert!(stopped.load(SeqCst));
    }
}
