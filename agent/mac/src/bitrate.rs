//! Encoder bitrate from the sender-side bandwidth estimate (str0m's TWCC, spec D3):
//! follow the estimate down at once, climb back more carefully, never below the floor or
//! above the pixel-count ceiling.

use std::collections::VecDeque;
use std::time::{Duration, Instant};

pub const FLOOR_BPS: u32 = 2_000_000;
/// Headroom left under the estimate for retransmissions and keyframes.
const USE_FRACTION: f64 = 0.85;
/// A change smaller than this is not worth reconfiguring the encoder for.
const MIN_STEP: f64 = 0.10;

/// How far over the stream's own ceiling the path is explored: str0m paces at 1.1 x its estimate,
/// so an estimate no higher than the encoder's rate makes every large frame (a window that opens,
/// the first frame of a scroll) and whatever follows it wait 100 to 150 ms.
const PACING_HEADROOM: u32 = 4;
/// A path that is too slow for what is sent builds a queue, and every packet then waits in it:
/// the round trip stays this much over the best one, without coming back once within `WINDOW`. A
/// Wi-Fi path that pauses or loses packets for some 25 ms comes back in between.
const QUEUE: Duration = Duration::from_millis(40);
const WINDOW: Duration = Duration::from_millis(500);
/// Only with enough on the way, half of what is believed or this: a browser acknowledges a few
/// small packets late, which looks the same.
const LOAD_BPS: u32 = 8_000_000;
/// ... or its queue is short and it throws away this much of what is sent in a second, if that was
/// more than a still screen sends (where a single lost packet is a tenth of a second's).
const LOSS: f32 = 0.20;
const LOSS_BYTES: u64 = 60_000;
/// The best round trip is looked for among those of this long.
const BEST_WITHIN: Duration = Duration::from_secs(60);
/// The believed rate falls to half at most within this long. The acknowledged bitrate an estimate
/// comes from is that of the last 150 ms and can be next to nothing. A path that really is slower
/// halves the rate again.
const STEP: Duration = Duration::from_secs(1);
/// No probes for this long after an estimate was not believed: on Wi-Fi a probe of 15 ms often
/// reads low as well, and the estimator would be restarted again and again.
const PROBE_PAUSE: Duration = Duration::from_secs(5);
/// str0m's pacer sends at this many times its estimate.
const PACING_FACTOR: f64 = 1.1;

/// What to do with a new estimate. `bps` is what the encoder is told, `desired` str0m's desired
/// bitrate: it probes up to twice as high.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Verdict {
    pub bps: u32,
    pub desired: u32,
    /// The estimator has to start over at `bps`.
    pub restart: bool,
}

/// What the path is believed to carry.
///
/// On a delay overuse str0m sets its estimate to 0.85 x the acknowledged bitrate. A nearly still
/// screen sends a few hundred kbit/s, so one late packet on a Wi-Fi path that carries 80 Mbit/s
/// takes the estimate to tens of kbit/s, and the next scroll begins blurred, short of frames and
/// paced at that rate; dragging a window began at 57 and was at 2 Mbit/s a second later. A drop is
/// therefore believed only when the path shows that it is too slow (`congested`); otherwise the
/// estimator is restarted at the last rate that was believed.
pub struct PathRate {
    ceiling: u32,
    believed: u32,
    sent: VecDeque<(Instant, usize)>,
    trips: VecDeque<(Instant, Duration)>,
    /// When the pacer will have sent everything it was given.
    clear_at: Option<Instant>,
    /// A drop was believed: the path is explored again as soon as its queue is gone.
    dropped: bool,
    quiet_until: Option<Instant>,
    /// How low the rate may go, and until when that holds (`STEP`).
    step: Option<(Instant, u32)>,
}

impl PathRate {
    /// `initial` is where the estimator starts, `cap` the stream's bitrate ceiling.
    pub fn new(initial: u32, cap: u32) -> Self {
        PathRate {
            ceiling: cap.saturating_mul(PACING_HEADROOM),
            believed: initial.max(FLOOR_BPS),
            sent: VecDeque::new(),
            trips: VecDeque::new(),
            clear_at: None,
            dropped: false,
            quiet_until: None,
            step: None,
        }
    }

    /// Probes go to twice what is believed (a probe is a burst that a slow path has to swallow)
    /// and never over the ceiling.
    pub fn desired(&self) -> u32 {
        self.believed.min(self.ceiling / 2)
    }

    /// A frame of `bytes` was handed to the connection. Returns when the pacer is done with it.
    pub fn sent(&mut self, now: Instant, bytes: usize) -> Instant {
        self.sent.push_back((now, bytes));
        self.forget(now);
        let takes = Duration::from_secs_f64(bytes as f64 * 8.0 / (self.believed as f64 * PACING_FACTOR));
        let clear_at = self.clear_at.map_or(now, |at| at.max(now)) + takes;
        self.clear_at = Some(clear_at);
        clear_at
    }

    fn forget(&mut self, now: Instant) {
        while self.sent.front().is_some_and(|(at, _)| now.saturating_duration_since(*at) > WINDOW) {
            self.sent.pop_front();
        }
    }

    fn congested(&mut self, now: Instant, loss: f32) -> bool {
        self.forget(now);
        let bytes: u64 = self.sent.iter().map(|(_, bytes)| *bytes as u64).sum();
        if loss >= LOSS && bytes >= LOSS_BYTES {
            return true;
        }
        let bps = bytes * 8 * 1000 / WINDOW.as_millis() as u64;
        if bps < (self.believed / 2).min(LOAD_BPS) as u64 {
            return false;
        }
        let best = self.best_trip();
        let recent = || self.trips.iter().filter(|(at, _)| now.saturating_duration_since(*at) <= WINDOW);
        best.is_some_and(|best| recent().count() >= 3 && recent().all(|(_, trip)| *trip > best + QUEUE))
    }

    fn lower(&mut self, now: Instant, estimate: u32) {
        let lowest = match self.step {
            Some((until, lowest)) if now < until => lowest,
            _ => {
                let lowest = (self.believed / 2).max(FLOOR_BPS);
                self.step = Some((now + STEP, lowest));
                lowest
            }
        };
        self.believed = estimate.max(lowest);
    }

    /// The best round trip of late, for the log.
    pub fn best_trip(&self) -> Option<Duration> {
        self.trips.iter().map(|(_, trip)| *trip).min()
    }

    /// The round trip of the packet that was acknowledged last.
    pub fn trip(&mut self, now: Instant, trip: Duration) {
        self.trips.push_back((now, trip));
        while self.trips.front().is_some_and(|(at, _)| now.saturating_duration_since(*at) > BEST_WITHIN) {
            self.trips.pop_front();
        }
    }

    /// `loss` is the share of the last second's packets that got lost.
    pub fn judge(&mut self, now: Instant, estimate_bps: u64, loss: f32) -> Verdict {
        // Under the encoder's floor (below about 3 Mbit/s is outside support) an estimate cannot
        // describe what is sent; the floor is also the slowest pacing that carries the stream.
        let estimate = estimate_bps.min(u32::MAX as u64) as u32;
        let much_lower = (estimate as f64) < self.believed as f64 * (1.0 - MIN_STEP);
        let congested = self.congested(now, loss);
        self.dropped |= congested && much_lower;
        let explore = !congested && std::mem::take(&mut self.dropped);
        if estimate >= self.believed {
            self.believed = estimate;
        } else if congested {
            self.lower(now, estimate);
        }
        // Whatever the estimator holds besides, it paces: it has to start over at what is believed.
        let restart = explore || much_lower && estimate < self.believed;
        if explore {
            self.quiet_until = None;
        } else if restart {
            self.quiet_until = Some(now + PROBE_PAUSE);
        }
        let quiet = self.quiet_until.is_some_and(|until| now < until);
        Verdict { bps: self.believed, desired: if quiet { 0 } else { self.desired() }, restart }
    }
}

pub struct BitrateController {
    cap: u32,
    current: u32,
}

impl BitrateController {
    /// A session starts at the ceiling for its size; the estimate only lowers it from there.
    pub fn new(cap: u32) -> Self {
        BitrateController { cap: cap.max(FLOOR_BPS), current: cap.max(FLOOR_BPS) }
    }
    pub fn current(&self) -> u32 {
        self.current
    }

    /// A new estimate arrived. Returns the bitrate to set when it changes meaningfully.
    pub fn on_estimate(&mut self, estimate_bps: u64) -> Option<u32> {
        let wanted = ((estimate_bps as f64 * USE_FRACTION) as u64).clamp(FLOOR_BPS as u64, self.cap as u64) as u32;
        let step = (wanted as f64 - self.current as f64).abs() / self.current as f64;
        // A change under 10 % is not worth reconfiguring the encoder for, unless it reaches the
        // floor or the ceiling.
        if wanted == self.current || step < MIN_STEP && wanted != FLOOR_BPS && wanted != self.cap {
            return None;
        }
        self.current = wanted;
        Some(wanted)
    }

    /// The stream size changed, and with it the ceiling.
    pub fn set_cap(&mut self, cap: u32) -> Option<u32> {
        self.cap = cap.max(FLOOR_BPS);
        if self.current > self.cap {
            self.current = self.cap;
            return Some(self.current);
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn it_starts_at_the_ceiling_and_never_above_it() {
        assert_eq!(BitrateController::new(20_000_000).current(), 20_000_000);
        assert_eq!(BitrateController::new(35_000_000).current(), 35_000_000);
        assert_eq!(BitrateController::new(1_000_000).current(), FLOOR_BPS, "a ceiling under the floor is raised to it");
    }

    const MBPS: u32 = 1_000_000;

    /// A path believed to carry 40 Mbit/s under a stream with a 20 Mbit/s ceiling.
    fn wide_path(now: Instant) -> PathRate {
        let mut path = PathRate::new(20 * MBPS, 20 * MBPS);
        assert_eq!(path.judge(now, 40_000_000, 0.0).bps, 40 * MBPS, "a higher estimate is always taken");
        path
    }

    /// Half a second of a stream of `bps`, 60 frames a second, on a path whose packets come back
    /// after `trips` (milliseconds, in turn). Ends at the returned time.
    fn stream(path: &mut PathRate, from: Instant, bps: u32, trips: &[u64]) -> Instant {
        let mut at = from;
        for i in 0..31 {
            path.sent(at, (bps / 60 / 8) as usize);
            if i % 6 == 0 {
                path.trip(at, Duration::from_millis(trips[i / 6 % trips.len()]));
            }
            at += Duration::from_micros(16_667);
        }
        at
    }
    const GOOD: &[u64] = &[8];
    const QUEUED: &[u64] = &[150];

    #[test]
    fn a_collapse_on_a_still_screen_restarts_the_estimator_where_it_was_and_the_encoder_keeps_its_rate() {
        let t = Instant::now();
        let mut path = wide_path(t);
        path.trip(t, Duration::from_millis(8));
        for i in 0..5 {
            let at = t + Duration::from_millis(i * 100);
            path.sent(at, 1_000); // the still screen's repeats, acknowledged when the browser gets to it
            path.trip(at, Duration::from_millis(110));
        }
        let verdict = path.judge(t + Duration::from_millis(500), 90_000, 0.1);
        assert_eq!(verdict, Verdict { bps: 40 * MBPS, desired: 0, restart: true }, "and no probes for a while");
        let later = path.judge(t + Duration::from_millis(500) + PROBE_PAUSE, 40_000_000, 0.0);
        assert_eq!(later, Verdict { bps: 40 * MBPS, desired: 40 * MBPS, restart: false }, "probing goes on after it");
    }

    #[test]
    fn a_path_that_pauses_and_loses_a_little_keeps_its_rate() {
        let mut t = Instant::now();
        let mut path = wide_path(t);
        for _ in 0..10 {
            t = stream(&mut path, t, 20 * MBPS, &[8, 60, 90, 12]);
            assert_eq!(path.judge(t, 300_000, 0.12).bps, 40 * MBPS);
        }
    }

    #[test]
    fn a_standing_queue_is_believed_and_the_path_explored_once_it_is_gone() {
        let t = Instant::now();
        let mut path = wide_path(t);
        let t = stream(&mut path, t, 20 * MBPS, GOOD);
        let t = stream(&mut path, t + WINDOW, 20 * MBPS, QUEUED);
        let slow = path.judge(t, 25_000_000, 0.0);
        assert_eq!(slow, Verdict { bps: 25 * MBPS, desired: 25 * MBPS, restart: false });
        let t = stream(&mut path, t + WINDOW, 20 * MBPS, GOOD);
        let better = path.judge(t, 25_000_000, 0.0);
        assert_eq!(better, Verdict { restart: true, ..slow }, "a new estimator probes at once");
        assert!(!path.judge(t, 25_000_000, 0.0).restart, "once");
    }

    #[test]
    fn one_event_halves_the_rate_at_most_and_a_slower_path_halves_it_again() {
        let mut t = Instant::now();
        let mut path = wide_path(t);
        t = stream(&mut path, t, 20 * MBPS, GOOD);
        t = stream(&mut path, t + WINDOW, 20 * MBPS, QUEUED);
        assert_eq!(path.judge(t, 300_000, 0.0), Verdict { bps: 20 * MBPS, desired: 0, restart: true });
        assert_eq!(path.judge(t, 300_000, 0.5).bps, 20 * MBPS, "however often it is read");
        for expected in [10, 5, 2, 2] {
            t = stream(&mut path, t + STEP, 20 * MBPS, QUEUED);
            assert_eq!(path.judge(t, 300_000, 0.0).bps / MBPS, expected);
        }
        assert_eq!(path.judge(t, 300_000, 0.0).bps, FLOOR_BPS);
    }

    #[test]
    fn heavy_loss_is_believed_without_a_queue() {
        let t = Instant::now();
        let mut path = wide_path(t);
        let t = stream(&mut path, t, 20 * MBPS, GOOD);
        assert_eq!(path.judge(t, 25_000_000, 0.3).bps, 25 * MBPS);
    }

    #[test]
    fn a_small_dip_is_passed_over() {
        let t = Instant::now();
        let mut path = wide_path(t);
        let verdict = path.judge(t, 37_000_000, 0.0);
        assert_eq!(verdict, Verdict { bps: 40 * MBPS, desired: 40 * MBPS, restart: false });
    }

    #[test]
    fn probes_stop_at_the_headroom_over_the_stream() {
        let mut path = PathRate::new(20 * MBPS, 20 * MBPS);
        assert_eq!(path.desired(), 20 * MBPS);
        path.judge(Instant::now(), 300_000_000, 0.0);
        assert_eq!(path.desired(), 40 * MBPS, "str0m probes up to twice this: 4 x the stream's ceiling");
    }

    #[test]
    fn frames_queue_behind_each_other_at_the_pacing_rate() {
        let t = Instant::now();
        let mut path = PathRate::new(20 * MBPS, 20 * MBPS);
        let first = path.sent(t, 275_000); // 2.2 Mbit at 22 Mbit/s
        assert_eq!((first - t).as_millis(), 100);
        let second = path.sent(t + Duration::from_millis(50), 27_500);
        assert_eq!((second - t).as_millis(), 110);
        let later = path.sent(t + Duration::from_secs(1), 27_500);
        assert_eq!((later - t).as_millis(), 1010, "an empty pacer starts at once");
    }

    #[test]
    fn a_low_estimate_cuts_the_bitrate_to_the_floor_and_no_lower() {
        let mut c = BitrateController::new(12_000_000);
        assert_eq!(c.on_estimate(500_000), Some(FLOOR_BPS));
        assert_eq!(c.on_estimate(100_000), None, "already at the floor");
        assert_eq!(c.current(), FLOOR_BPS);
    }

    #[test]
    fn the_bitrate_follows_the_estimate_with_headroom_and_stops_at_the_ceiling() {
        let mut c = BitrateController::new(12_000_000);
        assert_eq!(c.on_estimate(10_000_000), Some(8_500_000));
        assert_eq!(c.on_estimate(80_000_000), Some(12_000_000));
        assert_eq!(c.on_estimate(90_000_000), None);
        assert_eq!(c.current(), 12_000_000);
    }

    #[test]
    fn small_changes_do_not_reconfigure_the_encoder() {
        let mut c = BitrateController::new(12_000_000);
        assert_eq!(c.on_estimate(10_000_000), Some(8_500_000));
        assert_eq!(c.on_estimate(10_400_000), None);
        assert_eq!(c.on_estimate(9_700_000), None);
        assert_eq!(c.current(), 8_500_000);
    }

    #[test]
    fn a_step_of_exactly_ten_percent_is_applied_and_one_hair_under_is_not() {
        let at_8_5m = || {
            let mut c = BitrateController::new(12_000_000);
            assert_eq!(c.on_estimate(10_000_000), Some(8_500_000));
            c
        };
        // 8.5 Mbps * 1.1 = 9.35 Mbps and * 0.9 = 7.65 Mbps: exactly the smallest step worth taking.
        assert_eq!(at_8_5m().on_estimate(11_000_001), Some(9_350_000), "up by exactly 10 %");
        assert_eq!(at_8_5m().on_estimate(9_000_001), Some(7_650_000), "down by exactly 10 %");
        assert_eq!(at_8_5m().on_estimate(10_999_999), None, "just under 10 % up");
        assert_eq!(at_8_5m().on_estimate(9_000_002), None, "just under 10 % down");
    }

    #[test]
    fn a_small_step_that_reaches_the_floor_or_the_ceiling_is_still_applied() {
        // 2.1 Mbps to the 2 Mbps floor is under 5 %, but the floor is where the rate must end up.
        let mut c = BitrateController::new(2_100_000);
        assert_eq!(c.current(), 2_100_000);
        assert_eq!(c.on_estimate(500_000), Some(FLOOR_BPS));
        // 11.2 Mbps to the 12 Mbps ceiling is about 7 %: same.
        let mut c = BitrateController::new(12_000_000);
        assert_eq!(c.on_estimate(10_000_000), Some(8_500_000), "a session starts at the ceiling: come down first");
        assert_eq!(c.on_estimate(13_176_471), Some(11_200_000));
        assert_eq!(c.on_estimate(100_000_000), Some(12_000_000));
        // And a small step that stops short of either is not.
        assert_eq!(c.on_estimate(13_000_000), None, "11.05 Mbps is not worth a reconfiguration from 12");
    }

    #[test]
    fn a_smaller_stream_lowers_the_ceiling_and_the_current_rate() {
        let mut c = BitrateController::new(35_000_000);
        assert_eq!(c.current(), 35_000_000);
        assert_eq!(c.set_cap(20_000_000), Some(20_000_000));
        assert_eq!(c.set_cap(35_000_000), None, "raising the ceiling waits for an estimate");
        assert_eq!(c.current(), 20_000_000);
    }
}
