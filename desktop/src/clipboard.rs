//! The page's clipboard: text only, only while the window has focus, at most 64 KiB to
//! write. A refusal is a result, not an error, and clipboard text never reaches a log.

use std::sync::Mutex;

use serde_json::{json, Value};

const MAX_BYTES: usize = 64 * 1024;

/// One object for the life of the app: on Linux it serves what it wrote.
#[derive(Default)]
pub struct Clipboard(Mutex<Option<arboard::Clipboard>>);

impl Clipboard {
    fn with<T>(
        &self,
        action: impl FnOnce(&mut arboard::Clipboard) -> Result<T, arboard::Error>,
    ) -> Result<T, arboard::Error> {
        let mut slot = self.0.lock().unwrap();
        if slot.is_none() {
            *slot = Some(arboard::Clipboard::new()?);
        }
        action(slot.as_mut().expect("just set"))
    }

    pub fn read(&self, focused: bool) -> Value {
        if !focused {
            return refused("unfocused");
        }
        match self.with(|clipboard| clipboard.get_text()) {
            Ok(text) if !text.is_empty() => {
                json!({ "ok": true, "text": text, "concealed": concealed() })
            }
            Ok(_) | Err(arboard::Error::ContentNotAvailable) => {
                json!({ "ok": true, "text": "", "concealed": false })
            }
            Err(_) => {
                eprintln!("[clipboard] read failed");
                refused("failed")
            }
        }
    }

    /// `conceal` keeps the text out of the system's clipboard history and of clipboard managers.
    pub fn write(&self, focused: bool, text: &str, conceal: bool) -> Value {
        if !focused {
            return refused("unfocused");
        }
        let bytes = text.len();
        if bytes > MAX_BYTES {
            eprintln!("[clipboard] write refused: too-large, {bytes} bytes");
            return refused("too-large");
        }
        // Windows text uses CRLF; the page and the agent keep LF.
        let out = if cfg!(windows) {
            crlf(text)
        } else {
            text.to_string()
        };
        #[cfg(any(windows, target_os = "macos"))]
        if conceal {
            let written = self.with(|clipboard| {
                #[cfg(windows)]
                let set = arboard::SetExtWindows::exclude_from_monitoring(clipboard.set());
                #[cfg(target_os = "macos")]
                let set = arboard::SetExtApple::exclude_from_history(clipboard.set());
                set.text(out.as_str())
            });
            if written.is_ok() {
                return json!({ "ok": true, "concealed": true });
            }
            eprintln!("[clipboard] concealed mark dropped");
        }
        #[cfg(not(any(windows, target_os = "macos")))]
        let _ = conceal;
        match self.with(|clipboard| clipboard.set_text(out)) {
            Ok(()) => json!({ "ok": true, "concealed": false }),
            Err(_) => {
                eprintln!("[clipboard] write failed, {bytes} bytes");
                refused("failed")
            }
        }
    }
}

fn refused(reason: &str) -> Value {
    json!({ "ok": false, "reason": reason })
}

fn crlf(text: &str) -> String {
    text.replace("\r\n", "\n")
        .replace('\r', "\n")
        .replace('\n', "\r\n")
}

/// Windows clipboard managers skip an entry that carries the exclusion format or that sets
/// CanIncludeInClipboardHistory to DWORD 0. Any failure to find out means "not concealed":
/// the mark only ever lowers what is shared.
#[cfg(windows)]
fn concealed() -> bool {
    use clipboard_win::{formats::RawData, get_clipboard, is_format_avail, register_format};
    let excluded = register_format("ExcludeClipboardContentFromMonitorProcessing")
        .is_some_and(|format| is_format_avail(format.get()));
    excluded
        || register_format("CanIncludeInClipboardHistory")
            .and_then(|format| get_clipboard::<Vec<u8>, _>(RawData(format.get())).ok())
            .is_some_and(|data| data.get(..4) == Some(&[0; 4]))
}

/// What password managers on a Mac put beside the text (nspasteboard.org).
#[cfg(target_os = "macos")]
fn concealed() -> bool {
    use objc2_app_kit::NSPasteboard;
    use objc2_foundation::ns_string;
    NSPasteboard::generalPasteboard()
        .types()
        .is_some_and(|types| types.containsObject(ns_string!("org.nspasteboard.ConcealedType")))
}

#[cfg(not(any(windows, target_os = "macos")))]
fn concealed() -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_line_ends() {
        assert_eq!(crlf("a\nb\r\nc\rd"), "a\r\nb\r\nc\r\nd");
    }

    #[test]
    fn refusals_touch_nothing() {
        let clipboard = Clipboard::default();
        assert_eq!(clipboard.read(false), refused("unfocused"));
        assert_eq!(clipboard.write(false, "x", false), refused("unfocused"));
        let large = "가".repeat(MAX_BYTES / 3 + 1);
        assert_eq!(clipboard.write(true, &large, false), refused("too-large"));
        assert!(clipboard.0.lock().unwrap().is_none());
    }
}
