//! The log lines. launchd appends them to one file and adds no time, so each carries its own.
use std::ffi::CStr;

/// One line in the log, after the local time.
#[macro_export]
macro_rules! log {
    ($($arg:tt)*) => { println!("{} {}", $crate::log::now(), format_args!($($arg)*)) };
}

/// The local time as `12-26 09:15:02`.
pub fn now() -> String {
    let mut text = [0 as libc::c_char; 32];
    // SAFETY: both structs are ours, and strftime writes at most `text.len()` bytes with the
    // final NUL; when it writes none the buffer is still the empty string it started as.
    unsafe {
        let seconds = libc::time(std::ptr::null_mut());
        let mut local: libc::tm = std::mem::zeroed();
        libc::localtime_r(&seconds, &mut local);
        libc::strftime(text.as_mut_ptr(), text.len(), c"%m-%d %H:%M:%S".as_ptr(), &local);
        CStr::from_ptr(text.as_ptr()).to_string_lossy().into_owned()
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_time_has_its_fourteen_characters() {
        let now = super::now();
        assert_eq!(now.len(), 14, "{now}");
        assert_eq!((&now[2..3], &now[5..6], &now[8..9]), ("-", " ", ":"));
    }
}
