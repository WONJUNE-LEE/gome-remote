//! What the Windows key capture does with each key (hook.rs is the glue around it). Pure, so
//! it is tested on every system.
//!
//! Swallowed and forwarded to the page: the Windows keys; every key while a Windows key is
//! held (the system never saw the Windows key, so the WebView would report metaKey false);
//! Tab, Escape, F4 and Space while Alt is held; Escape while Ctrl is held. Everything else
//! passes through, F11 always. A key whose down was forwarded has its up forwarded, and a
//! key whose down passed keeps passing, so neither side is left with a stuck key.

use std::collections::HashSet;

use serde::Serialize;

const VK_TAB: u16 = 0x09;
const VK_ESCAPE: u16 = 0x1B;
const VK_SPACE: u16 = 0x20;
const VK_LWIN: u16 = 0x5B;
const VK_RWIN: u16 = 0x5C;
const VK_F4: u16 = 0x73;
const VK_F11: u16 = 0x7A;

/// One key event of the low-level hook. The modifiers are what the system knows, which
/// leaves out the keys swallowed here.
#[derive(Clone, Copy, Default)]
pub struct Input {
    pub vk: u16,
    pub scan: u16,
    pub extended: bool,
    pub down: bool,
    pub alt: bool,
    pub ctrl: bool,
    pub shift: bool,
}

/// What the page gets, with the values of a browser KeyboardEvent (US layout).
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyEvent {
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub code: &'static str,
    pub key: String,
    pub key_code: u16,
    pub location: u8,
    pub repeat: bool,
    pub alt_key: bool,
    pub ctrl_key: bool,
    pub shift_key: bool,
    pub meta_key: bool,
}

type Id = (u16, bool);

#[derive(Default)]
pub struct Capture {
    forwarded: Vec<Input>,
    passed: HashSet<Id>,
}

fn id(input: &Input) -> Id {
    (input.scan, input.extended)
}

impl Capture {
    /// `Some` means: swallow the key and give the page this event.
    pub fn key(&mut self, input: Input) -> Option<KeyEvent> {
        let held = self.forwarded.iter().position(|k| id(k) == id(&input));
        if !input.down {
            let Some(held) = held else {
                self.passed.remove(&id(&input));
                return None;
            };
            self.forwarded.remove(held);
            return Some(self.event(input, false));
        }
        if held.is_some() {
            return Some(self.event(input, true));
        }
        if self.passed.contains(&id(&input)) || !self.takes(&input) {
            self.passed.insert(id(&input));
            return None;
        }
        self.forwarded.push(input);
        Some(self.event(input, false))
    }

    /// The window lost the foreground or capture goes off: a keyup for every key the page
    /// still holds down.
    pub fn release(&mut self) -> Vec<KeyEvent> {
        self.passed.clear();
        let mut events = Vec::new();
        while let Some(key) = self.forwarded.pop() {
            let up = Input {
                down: false,
                alt: false,
                ctrl: false,
                shift: false,
                ..key
            };
            events.push(self.event(up, false));
        }
        events
    }

    fn holds(&self, vks: [u16; 3]) -> bool {
        self.forwarded.iter().any(|k| vks.contains(&k.vk))
    }

    fn takes(&self, input: &Input) -> bool {
        let alt = input.alt || self.holds([0x12, 0xA4, 0xA5]);
        let ctrl = input.ctrl || self.holds([0x11, 0xA2, 0xA3]);
        match input.vk {
            VK_F11 => false,
            VK_LWIN | VK_RWIN => true,
            _ if self.holds([VK_LWIN, VK_RWIN, VK_RWIN]) => true,
            VK_TAB | VK_F4 | VK_SPACE => alt,
            VK_ESCAPE => alt || ctrl,
            _ => false,
        }
    }

    fn event(&self, input: Input, repeat: bool) -> KeyEvent {
        let code = code(input.scan, input.extended);
        let shift = input.shift || self.holds([0x10, 0xA0, 0xA1]);
        KeyEvent {
            kind: if input.down { "keydown" } else { "keyup" },
            code,
            key: key(input.vk, shift),
            key_code: match input.vk {
                0xA0 | 0xA1 => 16,
                0xA2 | 0xA3 => 17,
                0xA4 | 0xA5 => 18,
                vk => vk,
            },
            location: location(code),
            repeat,
            alt_key: input.alt || self.holds([0x12, 0xA4, 0xA5]),
            ctrl_key: input.ctrl || self.holds([0x11, 0xA2, 0xA3]),
            shift_key: shift,
            meta_key: self.holds([VK_LWIN, VK_RWIN, VK_RWIN]),
        }
    }
}

/// KeyboardEvent.code, the physical key, from the set 1 scan code.
fn code(scan: u16, extended: bool) -> &'static str {
    const MAIN: [&str; 0x59] = [
        "",
        "Escape",
        "Digit1",
        "Digit2",
        "Digit3",
        "Digit4",
        "Digit5",
        "Digit6",
        "Digit7",
        "Digit8",
        "Digit9",
        "Digit0",
        "Minus",
        "Equal",
        "Backspace",
        "Tab",
        "KeyQ",
        "KeyW",
        "KeyE",
        "KeyR",
        "KeyT",
        "KeyY",
        "KeyU",
        "KeyI",
        "KeyO",
        "KeyP",
        "BracketLeft",
        "BracketRight",
        "Enter",
        "ControlLeft",
        "KeyA",
        "KeyS",
        "KeyD",
        "KeyF",
        "KeyG",
        "KeyH",
        "KeyJ",
        "KeyK",
        "KeyL",
        "Semicolon",
        "Quote",
        "Backquote",
        "ShiftLeft",
        "Backslash",
        "KeyZ",
        "KeyX",
        "KeyC",
        "KeyV",
        "KeyB",
        "KeyN",
        "KeyM",
        "Comma",
        "Period",
        "Slash",
        "ShiftRight",
        "NumpadMultiply",
        "AltLeft",
        "Space",
        "CapsLock",
        "F1",
        "F2",
        "F3",
        "F4",
        "F5",
        "F6",
        "F7",
        "F8",
        "F9",
        "F10",
        "Pause",
        "ScrollLock",
        "Numpad7",
        "Numpad8",
        "Numpad9",
        "NumpadSubtract",
        "Numpad4",
        "Numpad5",
        "Numpad6",
        "NumpadAdd",
        "Numpad1",
        "Numpad2",
        "Numpad3",
        "Numpad0",
        "NumpadDecimal",
        "",
        "",
        "IntlBackslash",
        "F11",
        "F12",
    ];
    match (scan, extended) {
        (0x1C, true) => "NumpadEnter",
        (0x1D, true) => "ControlRight",
        (0x35, true) => "NumpadDivide",
        (0x37, true) => "PrintScreen",
        (0x38, true) => "AltRight",
        (0x45, true) => "NumLock",
        (0x47, true) => "Home",
        (0x48, true) => "ArrowUp",
        (0x49, true) => "PageUp",
        (0x4B, true) => "ArrowLeft",
        (0x4D, true) => "ArrowRight",
        (0x4F, true) => "End",
        (0x50, true) => "ArrowDown",
        (0x51, true) => "PageDown",
        (0x52, true) => "Insert",
        (0x53, true) => "Delete",
        (0x5B, true) => "MetaLeft",
        (0x5C, true) => "MetaRight",
        (0x5D, true) => "ContextMenu",
        (0x71 | 0xF1, _) => "Lang2",
        (0x72 | 0xF2, _) => "Lang1",
        _ => MAIN.get(usize::from(scan)).copied().unwrap_or_default(),
    }
}

fn location(code: &str) -> u8 {
    match code {
        "ShiftLeft" | "ControlLeft" | "AltLeft" | "MetaLeft" => 1,
        "ShiftRight" | "ControlRight" | "AltRight" | "MetaRight" => 2,
        _ if code.starts_with("Numpad") => 3,
        _ => 0,
    }
}

/// KeyboardEvent.key on a US layout, from the virtual key.
fn key(vk: u16, shift: bool) -> String {
    let pick = |plain: char, shifted: char| (if shift { shifted } else { plain }).to_string();
    let digit = |n: u16| char::from(b'0' + n as u8);
    let named = match vk {
        0x30..=0x39 => {
            return pick(
                digit(vk - 0x30),
                b")!@#$%^&*("[usize::from(vk - 0x30)] as char,
            )
        }
        0x41..=0x5A => return pick(char::from(vk as u8 + 32), char::from(vk as u8)),
        0x60..=0x69 => return digit(vk - 0x60).to_string(),
        0x70..=0x87 => return format!("F{}", vk - 0x6F),
        0xBA => return pick(';', ':'),
        0xBB => return pick('=', '+'),
        0xBC => return pick(',', '<'),
        0xBD => return pick('-', '_'),
        0xBE => return pick('.', '>'),
        0xBF => return pick('/', '?'),
        0xC0 => return pick('`', '~'),
        0xDB => return pick('[', '{'),
        0xDC | 0xE2 => return pick('\\', '|'),
        0xDD => return pick(']', '}'),
        0xDE => return pick('\'', '"'),
        0x08 => "Backspace",
        VK_TAB => "Tab",
        0x0C => "Clear",
        0x0D => "Enter",
        0x10 | 0xA0 | 0xA1 => "Shift",
        0x11 | 0xA2 | 0xA3 => "Control",
        0x12 | 0xA4 | 0xA5 => "Alt",
        0x13 => "Pause",
        0x14 => "CapsLock",
        0x15 => "HangulMode",
        0x19 => "HanjaMode",
        VK_ESCAPE => "Escape",
        VK_SPACE => " ",
        0x21 => "PageUp",
        0x22 => "PageDown",
        0x23 => "End",
        0x24 => "Home",
        0x25 => "ArrowLeft",
        0x26 => "ArrowUp",
        0x27 => "ArrowRight",
        0x28 => "ArrowDown",
        0x2C => "PrintScreen",
        0x2D => "Insert",
        0x2E => "Delete",
        VK_LWIN | VK_RWIN => "Meta",
        0x5D => "ContextMenu",
        0x6A => "*",
        0x6B => "+",
        0x6D => "-",
        0x6E => ".",
        0x6F => "/",
        0x90 => "NumLock",
        0x91 => "ScrollLock",
        _ => "Unidentified",
    };
    named.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    const WIN: (u16, u16, bool) = (VK_LWIN, 0x5B, true);
    const ALT: (u16, u16, bool) = (0xA4, 0x38, false);
    const CTRL: (u16, u16, bool) = (0xA2, 0x1D, false);
    const SHIFT: (u16, u16, bool) = (0xA0, 0x2A, false);
    const V: (u16, u16, bool) = (0x56, 0x2F, false);
    const TAB: (u16, u16, bool) = (VK_TAB, 0x0F, false);
    const ESC: (u16, u16, bool) = (VK_ESCAPE, 0x01, false);
    const F11: (u16, u16, bool) = (VK_F11, 0x57, false);

    fn input((vk, scan, extended): (u16, u16, bool), down: bool) -> Input {
        Input {
            vk,
            scan,
            extended,
            down,
            ..Input::default()
        }
    }

    fn down(capture: &mut Capture, key: (u16, u16, bool)) -> Option<KeyEvent> {
        capture.key(input(key, true))
    }

    fn up(capture: &mut Capture, key: (u16, u16, bool)) -> Option<KeyEvent> {
        capture.key(input(key, false))
    }

    #[test]
    fn windows_combinations_go_to_the_page() {
        let mut capture = Capture::default();
        let win = down(&mut capture, WIN).unwrap();
        assert_eq!(
            (win.code, win.key.as_str(), win.key_code, win.location),
            ("MetaLeft", "Meta", 91, 1)
        );
        assert!(win.meta_key);
        let v = down(&mut capture, V).unwrap();
        assert_eq!(
            (v.kind, v.code, v.key.as_str(), v.key_code, v.meta_key),
            ("keydown", "KeyV", "v", 86, true)
        );
        assert!(down(&mut capture, V).unwrap().repeat);
        assert_eq!(up(&mut capture, V).unwrap().kind, "keyup");
        assert!(!up(&mut capture, WIN).unwrap().meta_key);
        assert_eq!(down(&mut capture, V), None);
    }

    #[test]
    fn a_shift_swallowed_with_the_windows_key_still_counts() {
        let mut capture = Capture::default();
        down(&mut capture, WIN);
        assert!(down(&mut capture, SHIFT).unwrap().shift_key);
        let v = down(&mut capture, V).unwrap();
        assert_eq!((v.key.as_str(), v.shift_key), ("V", true));
    }

    #[test]
    fn alt_and_ctrl_combinations() {
        let held = |key, alt, ctrl| {
            Capture::default().key(Input {
                alt,
                ctrl,
                ..input(key, true)
            })
        };
        for key in [TAB, ESC, (VK_F4, 0x3E, false), (VK_SPACE, 0x39, false)] {
            assert!(held(key, true, false).unwrap().alt_key);
        }
        assert!(held(ESC, false, true).unwrap().ctrl_key);
        for (key, alt, ctrl) in [
            (TAB, false, true),
            (TAB, false, false),
            (ESC, false, false),
            (V, true, false),
            (ALT, true, false),
            (CTRL, false, true),
            (F11, true, true),
        ] {
            assert_eq!(held(key, alt, ctrl), None, "{}", key.0);
        }
    }

    #[test]
    fn f11_passes_even_with_the_windows_key_held() {
        let mut capture = Capture::default();
        down(&mut capture, WIN);
        assert_eq!(down(&mut capture, F11), None);
        assert_eq!(up(&mut capture, F11), None);
    }

    #[test]
    fn a_key_the_system_saw_go_down_is_never_swallowed_afterwards() {
        let mut capture = Capture::default();
        assert_eq!(down(&mut capture, V), None);
        down(&mut capture, WIN);
        assert_eq!(down(&mut capture, V), None, "its repeat");
        assert_eq!(up(&mut capture, V), None, "and its up");
        assert!(down(&mut capture, V).is_some(), "pressed again");
    }

    #[test]
    fn release_lifts_every_forwarded_key_once() {
        let mut capture = Capture::default();
        down(&mut capture, WIN);
        down(&mut capture, V);
        let events = capture.release();
        let lifted: Vec<_> = events.iter().map(|e| (e.kind, e.code)).collect();
        assert_eq!(lifted, [("keyup", "KeyV"), ("keyup", "MetaLeft")]);
        assert!(!events[1].meta_key);
        assert!(capture.release().is_empty());
        assert_eq!(up(&mut capture, V), None);
    }

    #[test]
    fn codes_and_keys_that_depend_on_the_extended_flag() {
        assert_eq!(code(0x1C, false), "Enter");
        assert_eq!(code(0x1C, true), "NumpadEnter");
        assert_eq!(code(0x4B, true), "ArrowLeft");
        assert_eq!(code(0x4B, false), "Numpad4");
        assert_eq!(code(0x36, true), "ShiftRight");
        assert_eq!(code(0x45, false), "Pause");
        assert_eq!(code(0x200, false), "");
        assert_eq!(key(0x31, true), "!");
        assert_eq!(key(0x87, false), "F24");
        assert_eq!(key(0x15, false), "HangulMode");
    }
}
