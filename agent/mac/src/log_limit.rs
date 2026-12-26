//! At most one log line per interval, for what a stranger or a failing path can repeat without
//! end. The lines held back are counted, so the next printed line can say how many.
use std::time::{Duration, Instant};

const INTERVAL: Duration = Duration::from_secs(1);

pub struct LogLimiter {
    interval: Duration,
    last: Option<Instant>,
    held: u64,
}

impl Default for LogLimiter {
    fn default() -> Self {
        LogLimiter::every(INTERVAL)
    }
}

impl LogLimiter {
    pub fn every(interval: Duration) -> Self {
        LogLimiter { interval, last: None, held: 0 }
    }
    /// `Some(line)`: print this now (`text`, with the count of lines held back since the last
    /// one). `None`: stay quiet.
    pub fn line(&mut self, now: Instant, text: &str) -> Option<String> {
        if self.last.is_some_and(|last| now.saturating_duration_since(last) < self.interval) {
            self.held += 1;
            return None;
        }
        self.last = Some(now);
        Some(match std::mem::take(&mut self.held) {
            0 => text.to_string(),
            held => format!("{text} (and {held} more since the last line)"),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lines_are_limited_to_one_per_second_and_the_rest_are_counted() {
        let mut limiter = LogLimiter::default();
        let t0 = Instant::now();
        let mut at = |after| limiter.line(t0 + after, "x");
        assert_eq!(at(Duration::ZERO).as_deref(), Some("x"), "the first line is logged");
        for i in 1..=50 {
            assert_eq!(at(Duration::from_millis(i)), None);
        }
        assert_eq!(at(Duration::from_millis(999)), None);
        assert_eq!(at(INTERVAL).as_deref(), Some("x (and 51 more since the last line)"));
        assert_eq!(at(INTERVAL + Duration::from_millis(10)), None);
        assert_eq!(at(INTERVAL * 3).as_deref(), Some("x (and 1 more since the last line)"));
    }
}
