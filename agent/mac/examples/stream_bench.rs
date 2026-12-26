//! Measures the whole sending side (scaler, encoder, rate control, WebRTC) without the Screen
//! Recording permission: a synthetic 3840x2160 screen takes ScreenCaptureKit's place and goes
//! through the real `Sessions` and `Pipeline`. No input is injected. `scripts/stream-bench.mjs`
//! is the receiving side and prints the numbers.
//!
//!   cargo run --release --example stream_bench -- <tailnet ip> <pages.nv12>
//!
//! `pages.nv12` is a tall 3840-wide NV12 picture (two "pages" below each other). The control
//! `SCENE=drag` shows a window that follows the pointer messages instead (`DRAG=1` on the
//! receiving side), which measures the whole way round. `STILL_SECONDS` puts a longer still period before every round. The control
//! port is loopback only (reach it through `ssh -L`); media goes over the tailnet as always.
#[cfg(target_os = "macos")]
fn main() {
    bench::main()
}

#[cfg(not(target_os = "macos"))]
fn main() {
    eprintln!("stream_bench runs on macOS only");
}

#[cfg(target_os = "macos")]
mod bench {
    use gome_agent::clipboard::{Access, Board, PasteRead};
    use gome_agent::frame::{EncodedFrame, FrameTarget};
    use gome_agent::http::{Backend, SessionRequest};
    use gome_agent::mac::capture::{CaptureConfig, FrameFn, StartFn, StopFn, Stream};
    use gome_agent::mac::{ffi::*, pipeline::Pipeline};
    use gome_agent::peer::{self, PeerHooks};
    use gome_agent::protocol::InputMsg;
    use gome_agent::session::{Capture, Input, Parts, Platform, Sessions};
    use gome_agent::size::Size;
    use gome_agent::status::DisplayState;
    use std::any::Any;
    use std::fmt::Write as _;
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering::Relaxed};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    const W: usize = 3840;
    const H: usize = 2160;
    const PORT: u16 = 18479;
    /// The frame number is drawn as black and white cells this large at the top left.
    const CELL: usize = 64;
    const CELLS: usize = 20;

    struct Quiet;
    impl Platform for Quiet {
        fn screen_recording_granted(&self) -> bool {
            true
        }
        fn accessibility_granted(&self) -> bool {
            true
        }
        fn display_state(&self) -> DisplayState {
            DisplayState::Ok
        }
        fn screen_locked(&self) -> bool {
            false
        }
        fn native_pixels(&self) -> Option<Size> {
            Some(Size { w: W as u32, h: H as u32 })
        }
        fn wake_display(&self) -> Box<dyn Any + Send> {
            Box::new(())
        }
    }
    impl Board for Quiet {
        fn change_count(&self) -> i64 {
            0
        }
        fn access(&self) -> Access {
            Access::AlwaysDeny
        }
        fn read(&self) -> PasteRead {
            PasteRead::NoText
        }
        fn write(&self, _text: &str, _concealed: bool) -> i64 {
            0
        }
        fn write_files(&self, _files: &[std::path::PathBuf]) -> bool {
            false
        }
        fn holds_pasted_files(&self) -> bool {
            false
        }
        fn console_locked(&self) -> bool {
            false
        }
    }
    /// Where the pointer was last put. Nothing is posted to this Mac.
    #[derive(Clone, Default)]
    struct Pointer(Arc<Mutex<Option<(f64, f64)>>>);
    impl Input for Pointer {
        fn handle(&self, message: InputMsg) {
            if let InputMsg::Pointer { x, y } = message {
                *self.0.lock().unwrap() = Some((x, y));
            }
        }
        fn release_all(&self) {}
        fn type_keys(&self, _text: &str) {}
    }

    /// What is on the synthetic screen: a page, how far it is scrolled, and how much is typed.
    #[derive(Clone, Copy, PartialEq, Default)]
    struct Screen {
        page: usize,
        scroll: usize,
        typed: usize,
        dialog: bool,
        /// The top left corner of a window over the page.
        window: Option<(usize, usize)>,
    }

    /// The window stands where the pointer is. The driver counts its positions in the last digits
    /// of y; that number comes back in the picture.
    fn dragged(pointer: Option<(f64, f64)>) -> (Screen, u32) {
        let screen = Screen { page: 0, scroll: 600, ..Screen::default() };
        let Some((x, y)) = pointer else { return (screen, 0) };
        let at = ((x * W as f64) as usize & !1, (y * H as f64) as usize & !1);
        (Screen { window: Some(at), ..screen }, ((y - 0.3) * 1e7).round() as u32)
    }

    /// One 12 s round of work, after `still` more seconds of nothing. Returns the screen and the
    /// name of what is going on.
    fn screen_at(t: f64, still: f64) -> (Screen, &'static str) {
        let round = (t / (12.0 + still)) as usize;
        let t = (t % (12.0 + still) - still).max(0.0);
        let base = Screen { page: 0, scroll: ((round * 400) % 1600) & !1, ..Screen::default() };
        let ease = |x: f64| x * x * (3.0 - 2.0 * x);
        let scrolled = Screen { scroll: base.scroll + 1400, ..base };
        match t {
            t if t < 1.5 => (base, "still"),
            t if t < 2.3 => {
                let by = (ease((t - 1.5) / 0.8) * 700.0) as usize * 2;
                (Screen { scroll: base.scroll + by, ..base }, "scroll")
            }
            t if t < 3.1 => (scrolled, "still"),
            t if t < 5.1 => (Screen { typed: 1 + ((t - 3.1) / 0.13) as usize, ..scrolled }, "type"),
            t if t < 5.5 => (Screen { typed: 16, ..scrolled }, "still"),
            t if t < 6.1 => (Screen { page: 1, scroll: 0, ..base }, "switch"),
            t if t < 6.7 => (Screen { typed: 16, dialog: true, ..scrolled }, "switch"),
            t if t < 9.7 => {
                let x = (t - 6.7) * std::f64::consts::PI * 0.8;
                (
                    Screen {
                        typed: 16,
                        scroll: scrolled.scroll + 200 + (x.sin() * 450.0 + 450.0) as usize * 2,
                        ..base
                    },
                    "move",
                )
            }
            _ => (Screen { page: 1, scroll: 300, ..base }, "still"),
        }
    }

    struct Log {
        start: Instant,
        frames: Vec<(u32, f64, &'static str)>,
        rates: Vec<(f64, char, u64)>,
        /// When each encoded frame left the encoder, its bytes, whether it is a keyframe, and
        /// how long the encoder had it.
        encoded: Vec<(f64, usize, bool, f64)>,
    }
    type Shared = Arc<Mutex<Log>>;

    fn ms(log: &Log) -> f64 {
        log.start.elapsed().as_secs_f64() * 1000.0
    }

    /// Copies a window of `pages` into a new pixel buffer and draws the frame number on it.
    fn draw(pool: CFTypeRef, pages: &[u8], screen: Screen, id: u32) -> PixBuf {
        let tall = pages.len() * 2 / 3 / W;
        let mut pb: CVPixelBufferRef = std::ptr::null();
        assert_eq!(unsafe { CVPixelBufferPoolCreatePixelBuffer(std::ptr::null(), pool, &mut pb) }, 0);
        let buffer = PixBuf(pb);
        let top = if screen.page == 0 { 0 } else { tall / 2 } + screen.scroll;
        assert!(top + H <= tall, "the scene scrolls past the picture");
        unsafe {
            assert_eq!(CVPixelBufferLockBaseAddress(pb, 0), 0);
            for plane in 0..2 {
                let (dst, stride) =
                    (CVPixelBufferGetBaseAddressOfPlane(pb, plane), CVPixelBufferGetBytesPerRowOfPlane(pb, plane));
                let (from, rows, first) = if plane == 0 { (0, H, top) } else { (tall * W, H / 2, top / 2) };
                for y in 0..rows {
                    let src = pages.as_ptr().add(from + (first + y) * W);
                    std::ptr::copy_nonoverlapping(src, dst.add(y * stride), W);
                }
                if let Some((left, over)) = screen.window {
                    // 1700x1100 of the light page, under a grey title bar.
                    let (from, rows, over) = if plane == 0 { (from, 1100, over) } else { (from, 550, over / 2) };
                    let page = if plane == 0 { tall / 2 + 200 } else { (tall / 2 + 200) / 2 };
                    for y in 0..rows.min(if plane == 0 { H } else { H / 2 } - over) {
                        let to = dst.add((over + y) * stride + left);
                        if y < if plane == 0 { 56 } else { 28 } {
                            std::ptr::write_bytes(to, if plane == 0 { 205 } else { 128 }, 1700);
                        } else {
                            let src = pages.as_ptr().add(from + (page + y) * W + 400);
                            std::ptr::copy_nonoverlapping(src, to, 1700);
                        }
                    }
                }
                if plane == 0 {
                    let fill = |x: usize, y: usize, w: usize, h: usize, v: u8| {
                        for row in y..y + h {
                            std::ptr::write_bytes(dst.add(row * stride + x), v, w);
                        }
                    };
                    for i in 0..screen.typed {
                        // A letter: an upright and two bars.
                        let x = 900 + i * 22;
                        fill(x, 1000, 4, 32, 210);
                        fill(x, 1000 + (i % 4) * 8, 14, 4, 210);
                    }
                    if screen.dialog {
                        fill(1200, 700, 1400, 700, 235);
                        for line in 0..12 {
                            fill(1260, 760 + line * 50, 600 + (line * 173) % 600, 18, 60);
                        }
                    }
                    // White, black, 16 bits, then the parity and its complement.
                    let parity = id.count_ones() % 2;
                    for cell in 0..CELLS {
                        let on = match cell {
                            0 => 1,
                            1 => 0,
                            18 => parity,
                            19 => 1 - parity,
                            bit => (id >> (bit - 2)) & 1,
                        };
                        fill(cell * CELL, 0, CELL, CELL, if on == 1 { 235 } else { 16 });
                    }
                } else {
                    for y in 0..CELL / 2 {
                        std::ptr::write_bytes(dst.add(y * stride), 128, CELL * CELLS);
                    }
                }
            }
            CVPixelBufferUnlockBaseAddress(pb, 0);
        }
        buffer
    }

    struct Synthetic {
        fps: Arc<AtomicU32>,
        run: Arc<AtomicBool>,
    }
    impl Stream for Synthetic {
        fn update(&self, cfg: &CaptureConfig) -> Result<(), String> {
            self.fps.store(cfg.fps as u32, Relaxed);
            Ok(())
        }
        fn stop(self: Box<Self>) {
            self.run.store(false, Relaxed);
        }
    }

    /// Delivers a frame whenever the screen changed, at the configured rate, as
    /// ScreenCaptureKit does.
    fn source(pages: Arc<Vec<u8>>, log: Shared, pointer: Pointer) -> StartFn {
        Arc::new(move |cfg: CaptureConfig, on_frame: FrameFn, _: StopFn| {
            let (fps, run) = (Arc::new(AtomicU32::new(cfg.fps as u32)), Arc::new(AtomicBool::new(true)));
            let stream = Synthetic { fps: fps.clone(), run: run.clone() };
            let (pages, log, pointer) = (pages.clone(), log.clone(), pointer.clone());
            let still = std::env::var("STILL_SECONDS").ok().and_then(|v| v.parse().ok()).unwrap_or(0.0);
            let drag = std::env::var("SCENE").is_ok_and(|scene| scene == "drag");
            std::thread::spawn(move || {
                let (w, h, fmt) = (cf_i32(W as i32), cf_i32(H as i32), cf_i32(0x34323076));
                let attrs = cf_dict(&[
                    (unsafe { kCVPixelBufferWidthKey }, w.0),
                    (unsafe { kCVPixelBufferHeightKey }, h.0),
                    (unsafe { kCVPixelBufferPixelFormatTypeKey }, fmt.0),
                    (unsafe { kCVPixelBufferIOSurfacePropertiesKey }, cf_dict(&[]).0),
                ]);
                let mut pool: CFTypeRef = std::ptr::null();
                assert_eq!(
                    unsafe { CVPixelBufferPoolCreate(std::ptr::null(), std::ptr::null(), attrs.0, &mut pool) },
                    0
                );
                let pool = Cf(pool);
                let start = {
                    let mut log = log.lock().unwrap();
                    *log = Log { start: Instant::now(), frames: vec![], rates: vec![], encoded: vec![] };
                    log.start
                };
                let (mut shown, mut id, mut next) = (None, 0u32, Instant::now());
                while run.load(Relaxed) {
                    let (screen, what, number) = if drag {
                        let (screen, number) = dragged(*pointer.0.lock().unwrap());
                        (screen, "drag", Some(number))
                    } else {
                        let (screen, what) = screen_at(start.elapsed().as_secs_f64(), still);
                        (screen, what, None)
                    };
                    if shown != Some((screen, number)) {
                        shown = Some((screen, number));
                        id = number.unwrap_or(id + 1);
                        let frame = draw(pool.0, &pages, screen, id & 0xffff);
                        let now = Instant::now();
                        {
                            let mut log = log.lock().unwrap();
                            let at = ms(&log);
                            log.frames.push((id & 0xffff, at, what));
                        }
                        on_frame(frame.0, now);
                    }
                    next += Duration::from_nanos(1_000_000_000 / fps.load(Relaxed).max(1) as u64);
                    match next.checked_duration_since(Instant::now()) {
                        Some(wait) => std::thread::sleep(wait),
                        None => next = Instant::now(),
                    }
                }
            });
            Ok(Box::new(stream) as Box<dyn Stream>)
        })
    }

    /// The session's hooks with every bandwidth estimate written down on the way.
    struct Watched {
        hooks: Arc<dyn PeerHooks>,
        log: Shared,
    }
    impl PeerHooks for Watched {
        fn request_keyframe(&self) {
            let mut log = self.log.lock().unwrap();
            let at = ms(&log);
            log.rates.push((at, 'k', 0));
            drop(log);
            self.hooks.request_keyframe()
        }
        fn estimate(&self, bps: u64) {
            {
                let mut log = self.log.lock().unwrap();
                let at = ms(&log);
                log.rates.push((at, 'e', bps));
            }
            self.hooks.estimate(bps)
        }
        fn input(&self, data: &[u8]) {
            self.hooks.input(data)
        }
        fn input_closed(&self) {
            self.hooks.input_closed()
        }
        fn channel_open(&self) {
            self.hooks.channel_open()
        }
        fn silent(&self) {
            self.hooks.silent()
        }
        fn closed(&self) {
            self.hooks.closed()
        }
    }

    /// The real pipeline, with every encoded frame written down on its way to the peer.
    struct Measured {
        pipeline: Pipeline,
        log: Shared,
    }
    struct Tap {
        target: Arc<dyn FrameTarget>,
        log: Shared,
    }
    impl FrameTarget for Tap {
        fn send_frame(&self, frame: EncodedFrame) -> bool {
            let mut log = self.log.lock().unwrap();
            let entry = (ms(&log), frame.data.len(), frame.key, frame.submitted.elapsed().as_secs_f64() * 1000.0);
            log.encoded.push(entry);
            drop(log);
            self.target.send_frame(frame)
        }
        fn behind(&self) -> bool {
            self.target.behind()
        }
        fn stream_stopped(&self) {
            self.target.stream_stopped()
        }
    }
    impl Capture for Measured {
        fn start(&self, size: Size, bitrate: u32, target: Arc<dyn FrameTarget>) -> Result<(), String> {
            self.pipeline.start(size, bitrate, Arc::new(Tap { target, log: self.log.clone() }))
        }
        fn resize(&self, size: Size, bitrate_cap: u32) -> Result<(), String> {
            self.pipeline.resize(size, bitrate_cap)
        }
        fn stop(&self) {
            self.pipeline.stop()
        }
        fn request_keyframe(&self) {
            self.pipeline.request_keyframe()
        }
        fn set_bitrate(&self, bps: u32) {
            let mut log = self.log.lock().unwrap();
            let at = ms(&log);
            log.rates.push((at, 'b', bps as u64));
            drop(log);
            self.pipeline.set_bitrate(bps)
        }
        fn suspect(&self) -> bool {
            self.pipeline.suspect()
        }
        fn last_capture_at(&self) -> Option<u64> {
            self.pipeline.last_capture_at()
        }
    }

    pub fn main() {
        let args: Vec<String> = std::env::args().skip(1).collect();
        let [ip, pages] = &args[..] else { panic!("usage: stream_bench <tailnet ip> <pages.nv12>") };
        let pages = Arc::new(std::fs::read(pages).expect("the pages picture"));
        let log: Shared =
            Arc::new(Mutex::new(Log { start: Instant::now(), frames: vec![], rates: vec![], encoded: vec![] }));
        let watched = log.clone();
        let pointer = Pointer::default();
        let sessions = Sessions::new(Parts {
            bind: ip.parse().expect("an ip address"),
            platform: Box::new(Quiet),
            board: Box::new(Quiet),
            capture: Box::new(Measured {
                pipeline: Pipeline::from_source(source(pages, log.clone(), pointer.clone())),
                log: log.clone(),
            }),
            input: Box::new(pointer),
            accept: Box::new(move |sdp, params, hooks| {
                peer::accept(sdp, params, Arc::new(Watched { hooks, log: watched.clone() }))
            }),
        });
        let server = tiny_http::Server::http(("127.0.0.1", PORT)).expect("the control port");
        println!("[bench] ready on 127.0.0.1:{PORT}");
        loop {
            // A connection that broke is not the end of the server.
            let Ok(mut request) = server.recv() else { continue };
            let url = request.url().to_string();
            let body = if let Some(size) = url.strip_prefix("/offer/") {
                let (w, h) = size.split_once('x').expect("/offer/WxH");
                let mut sdp = String::new();
                request.as_reader().read_to_string(&mut sdp).unwrap();
                let size = Size { w: w.parse().unwrap(), h: h.parse().unwrap() };
                sessions.start_session(SessionRequest { size, sdp }).unwrap_or_else(|e| format!("error {e:?}"))
            } else if url == "/now" {
                ms(&log.lock().unwrap()).to_string()
            } else if url == "/log" {
                let log = log.lock().unwrap();
                let mut out = String::from("{\"frames\":[");
                for (i, (id, at, what)) in log.frames.iter().enumerate() {
                    write!(out, "{}[{id},{at:.2},\"{what}\"]", if i > 0 { "," } else { "" }).unwrap();
                }
                out.push_str("],\"rates\":[");
                for (i, (at, kind, bps)) in log.rates.iter().enumerate() {
                    write!(out, "{}[{at:.1},\"{kind}\",{bps}]", if i > 0 { "," } else { "" }).unwrap();
                }
                out.push_str("],\"encoded\":[");
                for (i, (at, bytes, key, took)) in log.encoded.iter().enumerate() {
                    write!(out, "{}[{at:.1},{bytes},{key},{took:.1}]", if i > 0 { "," } else { "" }).unwrap();
                }
                out + "]}"
            } else if url == "/quit" {
                std::process::exit(0)
            } else {
                String::new() // something else on this Mac looking at the open ports
            };
            let _ = request.respond(tiny_http::Response::from_string(body));
        }
    }
}
