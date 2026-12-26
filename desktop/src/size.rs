//! The window's size, kept for the next start. Its place is not: it opens in the middle of the
//! main screen, so a screen that is gone cannot hide it.

use std::path::Path;

use serde::{Deserialize, Serialize};
use tauri::Window;

pub const SMALLEST: (f64, f64) = (900.0, 620.0);
const FILE: &str = "window.json";

/// In logical pixels, and not of the maximised window: that is what it goes back to.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct Size {
    pub width: f64,
    pub height: f64,
    pub maximized: bool,
}

impl Default for Size {
    fn default() -> Self {
        Size {
            width: 1420.0,
            height: 940.0,
            maximized: false,
        }
    }
}

impl Size {
    pub fn load(dir: &Path) -> Size {
        std::fs::read(dir.join(FILE))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    pub fn save(&self, dir: &Path) {
        let written = serde_json::to_vec(self)
            .map_err(std::io::Error::from)
            .and_then(|bytes| std::fs::write(dir.join(FILE), bytes));
        if let Err(error) = written {
            eprintln!("The window's size is not kept: {error}");
        }
    }

    /// The window has another size now.
    pub fn follow(&mut self, window: &Window) {
        if window.is_minimized().unwrap_or(true) || window.is_fullscreen().unwrap_or(true) {
            return;
        }
        self.maximized = window.is_maximized().unwrap_or(false);
        if self.maximized {
            return;
        }
        if let (Ok(size), Ok(scale)) = (window.inner_size(), window.scale_factor()) {
            let size = size.to_logical::<f64>(scale);
            self.width = size.width.max(SMALLEST.0);
            self.height = size.height.max(SMALLEST.1);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_size_comes_back_and_a_missing_or_broken_file_is_the_first_start() {
        let dir = std::env::temp_dir().join(format!("gome-remote-size-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(Size::load(&dir), Size::default());
        let size = Size {
            width: 1111.0,
            height: 700.5,
            maximized: true,
        };
        size.save(&dir);
        assert_eq!(Size::load(&dir), size);
        std::fs::write(dir.join(FILE), "{").unwrap();
        assert_eq!(Size::load(&dir), Size::default());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
