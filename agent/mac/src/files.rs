//! Files the page pastes into the Mac. Each paste is a batch: a folder of its own under the
//! user's caches that the frames of the gateway fill, and whose contents then become the
//! pasteboard. A frame is one line of JSON,
//! `{"path":["dir","name"],"offset":0,"mtime":1700000000}` (or `{"path":[...],"dir":true}`),
//! and the bytes of the file behind it.
use serde_json::Value;
use std::fs::{self, File, OpenOptions};
use std::io::{Error, ErrorKind, Result, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

/// The longest frame: 2 MiB of the file and its head.
pub const MAX_FRAME: u64 = (2 << 20) + (64 << 10);
/// An older batch may still be being copied by Finder that long.
const KEEP: Duration = Duration::from_secs(3600);

pub struct Store(PathBuf);

fn invalid(what: &str) -> Error {
    Error::new(ErrorKind::InvalidData, what.to_string())
}

/// The gateway's name of a batch: 32 lower-case hex digits.
pub fn is_batch(name: &str) -> bool {
    name.len() == 32 && name.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn target(batch: &Path, head: &Value) -> Result<PathBuf> {
    let parts = head["path"].as_array().filter(|parts| !parts.is_empty()).ok_or_else(|| invalid("path"))?;
    let mut path = batch.to_path_buf();
    for part in parts {
        match part.as_str() {
            Some(name) if !["", ".", ".."].contains(&name) && !name.contains(['/', '\0']) => path.push(name),
            _ => return Err(invalid("path")),
        }
    }
    Ok(path)
}

impl Store {
    pub fn new(root: PathBuf) -> Store {
        Store(root)
    }

    pub fn put(&self, batch: &str, frame: &[u8]) -> Result<()> {
        let end = frame.iter().position(|&b| b == b'\n').ok_or_else(|| invalid("frame"))?;
        let head: Value = serde_json::from_slice(&frame[..end])?;
        let path = target(&self.0.join(batch), &head)?;
        if head["dir"] == true {
            return fs::create_dir_all(path);
        }
        let offset = head["offset"].as_u64().ok_or_else(|| invalid("offset"))?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut file =
            if offset == 0 { File::create_new(&path)? } else { OpenOptions::new().append(true).open(&path)? };
        if file.metadata()?.len() != offset {
            return Err(invalid("offset"));
        }
        file.write_all(&frame[end + 1..])?;
        if let Some(seconds) = head["mtime"].as_u64() {
            file.set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(seconds))?;
        }
        Ok(())
    }

    /// What was copied: the batch's own entries, not what is inside its folders.
    pub fn entries(&self, batch: &str) -> Result<Vec<PathBuf>> {
        let mut paths =
            fs::read_dir(self.0.join(batch))?.map(|entry| Ok(entry?.path())).collect::<Result<Vec<PathBuf>>>()?;
        paths.sort();
        Ok(paths)
    }

    pub fn remove(&self, batch: &str) -> Result<()> {
        match fs::remove_dir_all(self.0.join(batch)) {
            Err(e) if e.kind() != ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    }

    /// Removes the batches before this one that nobody can still be copying.
    pub fn tidy(&self, batch: &str) {
        for entry in fs::read_dir(&self.0).into_iter().flatten().flatten() {
            let age = entry.metadata().and_then(|m| m.modified()).ok().and_then(|at| at.elapsed().ok());
            if entry.file_name() != batch && age.is_some_and(|age| age > KEEP) {
                let _ = fs::remove_dir_all(entry.path());
            }
        }
    }
}

// ---- tests ----

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use serde_json::json;

    pub(crate) const BATCH: &str = "0123456789abcdef0123456789abcdef";

    /// A store in a folder of its own, removed at the end of the test.
    pub(crate) struct Temp(pub PathBuf);
    impl Temp {
        pub(crate) fn new(name: &str) -> Temp {
            let dir = std::env::temp_dir().join(format!("gome-agent-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            Temp(dir)
        }
        fn store(&self) -> Store {
            Store::new(self.0.clone())
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    pub(crate) fn frame(head: Value, data: &[u8]) -> Vec<u8> {
        [head.to_string().as_bytes(), b"\n", data].concat()
    }

    #[test]
    fn frames_build_files_and_folders_with_their_dates() {
        let (dir, name) = (Temp::new("build"), "보고서 1.txt");
        let store = dir.store();
        store.put(BATCH, &frame(json!({"path": [name], "offset": 0, "mtime": 1_700_000_000}), b"one\n")).unwrap();
        store.put(BATCH, &frame(json!({"path": [name], "offset": 4, "mtime": 1_700_000_000}), b"two")).unwrap();
        store.put(BATCH, &frame(json!({"path": ["폴더", "빈 파일"], "offset": 0}), b"")).unwrap();
        store.put(BATCH, &frame(json!({"path": ["폴더", "빈 폴더"], "dir": true}), b"")).unwrap();
        let root = dir.0.join(BATCH);
        assert_eq!(fs::read(root.join(name)).unwrap(), b"one\ntwo");
        let date = fs::metadata(root.join(name)).unwrap().modified().unwrap();
        assert_eq!(date.duration_since(SystemTime::UNIX_EPOCH).unwrap().as_secs(), 1_700_000_000);
        assert_eq!(fs::read(root.join("폴더/빈 파일")).unwrap(), b"");
        assert!(root.join("폴더/빈 폴더").is_dir());
        assert_eq!(store.entries(BATCH).unwrap(), [root.join(name), root.join("폴더")]);
        store.remove(BATCH).unwrap();
        assert!(!root.exists());
        store.remove(BATCH).unwrap();
    }

    #[test]
    fn a_frame_cannot_leave_its_batch_or_skip_bytes() {
        let dir = Temp::new("escape");
        let store = dir.store();
        for path in
            [json!([]), json!([".."]), json!(["a", ".."]), json!(["/etc"]), json!(["a/b"]), json!([""]), json!("a")]
        {
            assert!(store.put(BATCH, &frame(json!({"path": path, "offset": 0}), b"x")).is_err(), "{path}");
        }
        store.put(BATCH, &frame(json!({"path": ["a"], "offset": 0}), b"abc")).unwrap();
        assert!(store.put(BATCH, &frame(json!({"path": ["a"], "offset": 0}), b"x")).is_err());
        assert!(store.put(BATCH, &frame(json!({"path": ["a"], "offset": 9}), b"x")).is_err());
        assert!(store.put(BATCH, b"no head").is_err());
        assert_eq!(fs::read(dir.0.join(BATCH).join("a")).unwrap(), b"abc");
        assert_eq!(fs::read_dir(&dir.0).unwrap().count(), 1);
    }

    #[test]
    fn only_batches_older_than_an_hour_are_tidied() {
        let dir = Temp::new("tidy");
        let store = dir.store();
        for name in ["old", "recent", BATCH] {
            fs::create_dir_all(dir.0.join(name)).unwrap();
        }
        for name in ["old", BATCH] {
            let long_ago = SystemTime::now() - Duration::from_secs(4000);
            File::open(dir.0.join(name)).unwrap().set_modified(long_ago).unwrap();
        }
        store.tidy(BATCH);
        assert!(!dir.0.join("old").exists());
        assert!(dir.0.join("recent").exists() && dir.0.join(BATCH).exists());
    }

    #[test]
    fn batch_names_are_hex_only() {
        assert!(is_batch(BATCH));
        for bad in ["", "..", "0123", &BATCH.to_uppercase(), &BATCH.replace('0', "/")] {
            assert!(!is_batch(bad), "{bad}");
        }
    }
}
