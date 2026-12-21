//! The Windows key capture's low-level keyboard hook, on its own thread with a message loop.
//! It acts only while the app's window is the foreground window; what it takes is keys.rs.

use std::{cell::RefCell, sync::mpsc, thread::JoinHandle};

use windows::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, WPARAM},
    System::{LibraryLoader::GetModuleHandleW, Threading::GetCurrentThreadId},
    UI::{
        Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK},
        Input::KeyboardAndMouse::{GetAsyncKeyState, VIRTUAL_KEY, VK_CONTROL, VK_MENU, VK_SHIFT},
        WindowsAndMessaging::{
            CallNextHookEx, GetForegroundWindow, GetMessageW, PeekMessageW, PostThreadMessageW,
            SetWindowsHookExW, UnhookWindowsHookEx, EVENT_SYSTEM_FOREGROUND, HC_ACTION,
            KBDLLHOOKSTRUCT, LLKHF_ALTDOWN, LLKHF_EXTENDED, LLKHF_INJECTED, MSG, PM_NOREMOVE,
            WH_KEYBOARD_LL, WINEVENT_OUTOFCONTEXT, WM_KEYDOWN, WM_QUIT, WM_SYSKEYDOWN,
        },
    },
};

use crate::keys::{Capture, Input, KeyEvent};

struct Context {
    window: isize,
    accept_injected: bool,
    capture: Capture,
    sink: Box<dyn Fn(KeyEvent)>,
}

impl Context {
    fn release(&mut self) {
        for event in self.capture.release() {
            (self.sink)(event);
        }
    }
}

thread_local! {
    static CONTEXT: RefCell<Option<Context>> = const { RefCell::new(None) };
}

/// Installed until dropped; dropping it sends a keyup for every key still held.
pub struct Hook {
    thread: u32,
    join: Option<JoinHandle<()>>,
}

impl Hook {
    /// `window` is the window whose keys are taken. Injected input is ignored except in the
    /// test.
    pub fn start(
        window: isize,
        accept_injected: bool,
        sink: impl Fn(KeyEvent) + Send + 'static,
    ) -> windows::core::Result<Hook> {
        let (ready, installed) = mpsc::channel();
        let join = std::thread::spawn(move || unsafe {
            CONTEXT.set(Some(Context {
                window,
                accept_injected,
                capture: Capture::default(),
                sink: Box::new(sink),
            }));
            let module = GetModuleHandleW(None).map(Into::into).ok();
            let hook = match SetWindowsHookExW(WH_KEYBOARD_LL, Some(on_key), module, 0) {
                Ok(hook) => hook,
                Err(error) => {
                    let _ = ready.send(Err(error));
                    return;
                }
            };
            let foreground = SetWinEventHook(
                EVENT_SYSTEM_FOREGROUND,
                EVENT_SYSTEM_FOREGROUND,
                None,
                Some(on_foreground),
                0,
                0,
                WINEVENT_OUTOFCONTEXT,
            );
            let mut message = MSG::default();
            // The thread has its message queue before anyone can post to it.
            let _ = PeekMessageW(&mut message, None, 0, 0, PM_NOREMOVE);
            let _ = ready.send(Ok(GetCurrentThreadId()));
            while GetMessageW(&mut message, None, 0, 0).0 > 0 {}
            let _ = UnhookWindowsHookEx(hook);
            let _ = UnhookWinEvent(foreground);
            if let Some(mut context) = CONTEXT.take() {
                context.release();
            }
        });
        let thread = installed.recv().expect("the hook thread answers")?;
        Ok(Hook {
            thread,
            join: Some(join),
        })
    }
}

impl Drop for Hook {
    fn drop(&mut self) {
        unsafe {
            let _ = PostThreadMessageW(self.thread, WM_QUIT, WPARAM(0), LPARAM(0));
        }
        if let Some(join) = self.join.take() {
            let _ = join.join();
        }
    }
}

fn held(key: VIRTUAL_KEY) -> bool {
    unsafe { GetAsyncKeyState(i32::from(key.0)) < 0 }
}

unsafe extern "system" fn on_key(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32 {
        // SAFETY: for HC_ACTION the system passes a KBDLLHOOKSTRUCT.
        let key = unsafe { &*(lparam.0 as *const KBDLLHOOKSTRUCT) };
        let swallow = CONTEXT.with_borrow_mut(|context| {
            let Some(context) = context else { return false };
            if unsafe { GetForegroundWindow() }.0 as isize != context.window
                || (!context.accept_injected && key.flags.contains(LLKHF_INJECTED))
            {
                return false;
            }
            let message = wparam.0 as u32;
            let event = context.capture.key(Input {
                vk: key.vkCode as u16,
                scan: key.scanCode as u16,
                extended: key.flags.contains(LLKHF_EXTENDED),
                down: message == WM_KEYDOWN || message == WM_SYSKEYDOWN,
                alt: key.flags.contains(LLKHF_ALTDOWN) || held(VK_MENU),
                ctrl: held(VK_CONTROL),
                shift: held(VK_SHIFT),
            });
            match event {
                Some(event) => {
                    (context.sink)(event);
                    true
                }
                None => false,
            }
        });
        if swallow {
            return LRESULT(1);
        }
    }
    unsafe { CallNextHookEx(None, code, wparam, lparam) }
}

unsafe extern "system" fn on_foreground(
    _hook: HWINEVENTHOOK,
    _event: u32,
    window: HWND,
    _object: i32,
    _child: i32,
    _thread: u32,
    _time: u32,
) {
    CONTEXT.with_borrow_mut(|context| {
        if let Some(context) = context {
            if window.0 as isize != context.window {
                context.release();
            }
        }
    });
}

/// The real hook with real (injected) input. Needs an interactive desktop: CI runs it on
/// the Windows runner.
#[cfg(test)]
mod tests {
    use std::{sync::Mutex, time::Duration};

    use windows::Win32::UI::{
        Input::KeyboardAndMouse::{
            MapVirtualKeyW, SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT,
            KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, MAPVK_VK_TO_VSC, VK_LMENU, VK_LWIN, VK_TAB,
            VK_V,
        },
        WindowsAndMessaging::{DispatchMessageW, PM_REMOVE},
    };

    use super::*;

    /// What got past the capture: (vk, down).
    static PASSED: Mutex<Vec<(u16, bool)>> = Mutex::new(Vec::new());

    unsafe extern "system" fn sentinel(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if code == HC_ACTION as i32 {
            let key = unsafe { &*(lparam.0 as *const KBDLLHOOKSTRUCT) };
            if key.flags.contains(LLKHF_INJECTED) {
                let message = wparam.0 as u32;
                PASSED.lock().unwrap().push((
                    key.vkCode as u16,
                    message == WM_KEYDOWN || message == WM_SYSKEYDOWN,
                ));
            }
        }
        unsafe { CallNextHookEx(None, code, wparam, lparam) }
    }

    fn send(key: VIRTUAL_KEY, down: bool) {
        let mut flags = Default::default();
        if key == VK_LWIN {
            flags |= KEYEVENTF_EXTENDEDKEY;
        }
        if !down {
            flags |= KEYEVENTF_KEYUP;
        }
        let input = INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: key,
                    wScan: unsafe { MapVirtualKeyW(u32::from(key.0), MAPVK_VK_TO_VSC) } as u16,
                    dwFlags: flags,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        };
        let sent = unsafe { SendInput(&[input], size_of::<INPUT>() as i32) };
        assert_eq!(
            sent,
            1,
            "SendInput: {}",
            windows::core::Error::from_thread()
        );
    }

    #[test]
    fn the_hook_takes_windows_and_alt_tab_and_nothing_leaks() {
        // The sentinel is installed first, so it is called after the capture: it sees only
        // what the capture let through.
        let (ready, installed) = mpsc::channel();
        let (stop, stopped) = mpsc::channel::<()>();
        let watcher = std::thread::spawn(move || unsafe {
            let hook = SetWindowsHookExW(WH_KEYBOARD_LL, Some(sentinel), None, 0).unwrap();
            ready.send(()).unwrap();
            let mut message = MSG::default();
            while stopped.try_recv().is_err() {
                while PeekMessageW(&mut message, None, 0, 0, PM_REMOVE).as_bool() {
                    DispatchMessageW(&message);
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            UnhookWindowsHookEx(hook).unwrap();
        });
        installed.recv().unwrap();

        // Whatever is in front plays the app's window.
        let window = unsafe { GetForegroundWindow() };
        assert!(!window.is_invalid(), "no foreground window on this desktop");
        let (keys, received) = mpsc::channel();
        let capture = Hook::start(window.0 as isize, true, move |event| {
            keys.send(event).unwrap();
        })
        .expect("SetWindowsHookExW");

        for (key, down) in [
            (VK_LWIN, true),
            (VK_V, true),
            (VK_V, false),
            (VK_LWIN, false),
            (VK_LMENU, true),
            (VK_TAB, true),
            (VK_TAB, false),
            (VK_LMENU, false),
            // Left held when the capture goes off.
            (VK_LWIN, true),
        ] {
            send(key, down);
            std::thread::sleep(Duration::from_millis(30));
        }
        std::thread::sleep(Duration::from_millis(300));
        drop(capture);
        send(VK_LWIN, false);
        std::thread::sleep(Duration::from_millis(300));
        stop.send(()).unwrap();
        watcher.join().unwrap();

        let forwarded: Vec<_> = received
            .try_iter()
            .map(|e| (e.kind, e.code, e.meta_key, e.alt_key))
            .collect();
        assert_eq!(
            forwarded,
            [
                ("keydown", "MetaLeft", true, false),
                ("keydown", "KeyV", true, false),
                ("keyup", "KeyV", true, false),
                ("keyup", "MetaLeft", false, false),
                ("keydown", "Tab", false, true),
                ("keyup", "Tab", false, true),
                ("keydown", "MetaLeft", true, false),
                ("keyup", "MetaLeft", false, false),
            ]
        );
        // Only Alt itself got through, and the up of the Windows key released above, which
        // came after the capture was gone.
        assert_eq!(
            *PASSED.lock().unwrap(),
            [(VK_LMENU.0, true), (VK_LMENU.0, false), (VK_LWIN.0, false)]
        );
    }
}
