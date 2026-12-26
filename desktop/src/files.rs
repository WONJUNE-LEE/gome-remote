//! Files copied on this computer and pasted into the remote one. The page learns only that
//! the clipboard holds some (`readClipboard`); when it asks for them, the app reads them and
//! sends them to the gateway, frame by frame. A frame is one line of JSON that says where its
//! bytes go, then up to 2 MiB of the file.

use std::{
    collections::HashSet,
    ffi::OsStr,
    fs,
    hash::{DefaultHasher, Hash, Hasher},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering::SeqCst},
        Mutex,
    },
    time::{Duration, Instant, UNIX_EPOCH},
};

use serde_json::{json, Value};
use tauri::{AppHandle, Manager};
use tokio::io::AsyncReadExt;

use crate::app::{self, Shared};

const CHUNK: u64 = 2 << 20;
/// More than this is refused: it would fill the remote computer's disk before anyone notices.
const MAX_TOTAL: u64 = 10 << 30;
const PROGRESS_EVERY: Duration = Duration::from_millis(100);
const FRAME_TIMEOUT: Duration = Duration::from_secs(60);
const NOT_SENT: &str = "파일을 보내지 못했습니다. 연결을 확인해주세요.";

#[derive(Default)]
pub struct Files {
    /// The files the page was last told of, under the name it knows them by.
    offer: Mutex<Option<(String, Vec<PathBuf>)>>,
    /// The target the last paste went to, its id and what it was.
    sent: Mutex<Option<(String, String, u64)>>,
    /// Raised by every paste and every cancellation; an older paste stops.
    run: AtomicU64,
}

/// A file or folder to send, and the names that lead to it on the other side.
#[derive(Debug, PartialEq, Hash)]
struct Entry {
    from: PathBuf,
    path: Vec<String>,
    /// None for a folder.
    size: Option<u64>,
    mtime: Option<u64>,
}

enum Stop {
    Cancelled,
    Failed(String),
}

impl Files {
    /// What the page may know of the files on the clipboard. Copying them again gives them a
    /// new id, by the clipboard's `serial`.
    pub fn offer(&self, serial: u64, paths: Vec<PathBuf>) -> Value {
        let id = format!("{:016x}", fingerprint(&(serial, &paths)));
        let view = json!({ "id": id, "count": paths.len() });
        *self.offer.lock().unwrap() = Some((id, paths));
        view
    }

    pub fn cancel(&self) {
        self.run.fetch_add(1, SeqCst);
    }
}

fn fingerprint(value: &impl Hash) -> u64 {
    let mut hash = DefaultHasher::new();
    value.hash(&mut hash);
    hash.finish()
}

fn mtime(meta: &fs::Metadata) -> Option<u64> {
    let since = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
    Some(since.as_secs())
}

/// Lists what is under `from`, folders before what they hold. Links are left out: what they
/// point to need not be meant, and may lead back here.
fn walk(from: &Path, path: Vec<String>, entries: &mut Vec<Entry>) -> std::io::Result<()> {
    let meta = fs::symlink_metadata(from)?;
    let folder = meta.is_dir();
    if !folder && !meta.is_file() {
        return Ok(());
    }
    entries.push(Entry {
        from: from.to_path_buf(),
        path: path.clone(),
        size: (!folder).then_some(meta.len()),
        mtime: mtime(&meta),
    });
    if folder {
        for child in fs::read_dir(from)? {
            let child = child?;
            let mut path = path.clone();
            path.push(child.file_name().to_string_lossy().into_owned());
            walk(&child.path(), path, entries)?;
        }
    }
    Ok(())
}

fn list(paths: &[PathBuf]) -> Result<Vec<Entry>, String> {
    let mut entries = Vec::new();
    let mut names = HashSet::new();
    for path in paths {
        let name = path.file_name().ok_or("드라이브는 붙여넣을 수 없습니다.")?;
        let name = name.to_string_lossy().into_owned();
        walk(path, vec![free_name(path, &name, &mut names)], &mut entries)
            .map_err(|_| unreadable(&name))?;
    }
    if entries.iter().filter_map(|e| e.size).sum::<u64>() > MAX_TOTAL {
        return Err("한 번에 10GB까지만 붙여넣을 수 있습니다.".into());
    }
    Ok(entries)
}

/// Search results can hold two files of one name; the second becomes "name (2).txt". A Mac
/// does not tell capitals apart.
fn free_name(path: &Path, name: &str, taken: &mut HashSet<String>) -> String {
    let part = |part: Option<&OsStr>| part.unwrap_or_default().to_string_lossy().into_owned();
    let (stem, dot, extension) = match path.extension() {
        Some(extension) if path.is_file() => (part(path.file_stem()), ".", part(Some(extension))),
        _ => (name.to_string(), "", String::new()),
    };
    std::iter::once(name.to_string())
        .chain((2..).map(|n| format!("{stem} ({n}){dot}{extension}")))
        .find(|name| taken.insert(name.to_lowercase()))
        .expect("there is always a next number")
}

fn unreadable(name: &str) -> String {
    format!("{name} 파일을 읽지 못했습니다.")
}

fn frame(head: Value, data: &[u8]) -> Vec<u8> {
    let mut frame = head.to_string().into_bytes();
    frame.push(b'\n');
    frame.extend_from_slice(data);
    frame
}

/// Sends the files the page knows as `id` to a target of the gateway. Resolves when they are
/// the remote clipboard: `{ok: true}`, or `{ok: false, error?}` (no error when cancelled).
/// `again`: that clipboard still holds what was sent last, which need not go twice.
pub async fn send(app: &AppHandle, target: &str, id: &str, again: bool) -> Value {
    let shared = app.state::<Shared>();
    let run = shared.files.run.fetch_add(1, SeqCst) + 1;
    let offer = shared.files.offer.lock().unwrap().clone();
    let result = match offer {
        Some((offered, paths)) if offered == id => {
            transfer(app, target, run, paths, id, again).await
        }
        _ => Err(Stop::Failed(
            "복사한 파일이 바뀌었습니다. 다시 붙여넣으세요.".into(),
        )),
    };
    match result {
        Ok(()) => json!({ "ok": true }),
        Err(Stop::Cancelled) => json!({ "ok": false }),
        Err(Stop::Failed(error)) => json!({ "ok": false, "error": error }),
    }
}

async fn transfer(
    app: &AppHandle,
    target: &str,
    run: u64,
    paths: Vec<PathBuf>,
    id: &str,
    again: bool,
) -> Result<(), Stop> {
    let files = &app.state::<Shared>().files;
    let last = files.sent.lock().unwrap().clone().filter(|_| again);
    let listed = tokio::task::spawn_blocking(move || list(&paths))
        .await
        .map_err(|_| Stop::Failed(NOT_SENT.into()))?;
    let entries = match (listed, &last) {
        (Ok(entries), _) => entries,
        // Moved or deleted here since; the remote computer still has them.
        (Err(_), Some((to, sent, _))) if to == target && sent == id => return Ok(()),
        (Err(error), _) => return Err(Stop::Failed(error)),
    };
    if entries.is_empty() {
        return Err(Stop::Failed("붙여넣을 수 있는 파일이 없습니다.".into()));
    }
    let print = fingerprint(&entries);
    if last.is_some_and(|(to, _, sent)| to == target && sent == print) {
        return Ok(());
    }
    let upload = Upload::new(app, target, run).ok_or_else(|| Stop::Failed(NOT_SENT.into()))?;
    let result = upload.all(&entries).await;
    if result.is_ok() {
        *files.sent.lock().unwrap() = Some((target.to_string(), id.to_string(), print));
    } else {
        let _ = upload.ask(reqwest::Method::DELETE, Vec::new()).await;
    }
    result
}

struct Upload<'a> {
    app: &'a AppHandle,
    run: u64,
    client: reqwest::Client,
    url: String,
    origin: String,
}

impl<'a> Upload<'a> {
    fn new(app: &'a AppHandle, target: &str, run: u64) -> Option<Self> {
        let origin = app.state::<Shared>().gateway();
        let batch = new_batch();
        Some(Upload {
            app,
            run,
            client: app::client(app, FRAME_TIMEOUT)?,
            url: format!("{origin}/api/targets/{target}/files/{batch:032x}"),
            origin,
        })
    }

    async fn all(&self, entries: &[Entry]) -> Result<(), Stop> {
        let total: u64 = entries.iter().filter_map(|entry| entry.size).sum();
        let (mut sent, mut told) = (0, None::<Instant>);
        for entry in entries {
            if entry.size.is_none() {
                let head = json!({ "path": entry.path, "dir": true });
                self.step(reqwest::Method::PUT, frame(head, b"")).await?;
                continue;
            }
            let unreadable =
                |_| Stop::Failed(unreadable(entry.path.last().map_or("", String::as_str)));
            let mut file = tokio::fs::File::open(&entry.from)
                .await
                .map_err(unreadable)?;
            let mut offset = 0;
            loop {
                let mut data = Vec::with_capacity(CHUNK as usize);
                (&mut file)
                    .take(CHUNK)
                    .read_to_end(&mut data)
                    .await
                    .map_err(unreadable)?;
                // An empty file still is one frame.
                if data.is_empty() && offset > 0 {
                    break;
                }
                let head = json!({ "path": entry.path, "offset": offset, "mtime": entry.mtime });
                self.step(reqwest::Method::PUT, frame(head, &data)).await?;
                offset += data.len() as u64;
                sent += data.len() as u64;
                if told.is_none_or(|at| at.elapsed() > PROGRESS_EVERY) {
                    told = Some(Instant::now());
                    let progress = json!({ "sent": sent, "total": total });
                    app::emit_gateway(self.app, "file-progress", &progress);
                }
                if (data.len() as u64) < CHUNK {
                    break;
                }
            }
            // Written to meanwhile (a download, for one): what was read is a mix of the two.
            let now = file.metadata().await.map_err(unreadable)?;
            if entry.size != Some(offset) || entry.mtime != mtime(&now) {
                let name = entry.path.last().map_or("", String::as_str);
                return Err(Stop::Failed(format!(
                    "{name} 파일이 보내는 동안 바뀌었습니다. 다시 붙여넣으세요."
                )));
            }
        }
        self.step(reqwest::Method::POST, Vec::new()).await
    }

    async fn step(&self, method: reqwest::Method, body: Vec<u8>) -> Result<(), Stop> {
        if self.app.state::<Shared>().files.run.load(SeqCst) != self.run {
            return Err(Stop::Cancelled);
        }
        self.ask(method, body).await.map_err(Stop::Failed)
    }

    async fn ask(&self, method: reqwest::Method, body: Vec<u8>) -> Result<(), String> {
        let request = self
            .client
            .request(method, &self.url)
            .header("Origin", &self.origin)
            .header("Content-Type", "application/octet-stream")
            .body(body);
        let response = request.send().await.map_err(|error| {
            eprintln!("[files] {}", error.without_url());
            NOT_SENT.to_string()
        })?;
        if response.status().is_success() {
            return Ok(());
        }
        let text = response.text().await.unwrap_or_default();
        let answer: Value = serde_json::from_str(&text).unwrap_or_default();
        Err(answer["error"].as_str().unwrap_or(NOT_SENT).to_string())
    }
}

/// A name nobody else uses for a batch; it is no secret.
fn new_batch() -> u128 {
    use std::hash::{BuildHasher, RandomState};
    let half = || u128::from(RandomState::new().hash_one(Instant::now()));
    half() << 64 | half()
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Temp(PathBuf);
    impl Temp {
        fn new(name: &str) -> Temp {
            let dir =
                std::env::temp_dir().join(format!("gome-remote-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(dir.join("폴더/안")).unwrap();
            fs::write(dir.join("폴더/안/a.txt"), b"abc").unwrap();
            fs::write(dir.join("b.txt"), b"").unwrap();
            Temp(dir)
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn folders_come_with_everything_in_them_and_links_stay_out() {
        let dir = Temp::new("list");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&dir.0, dir.0.join("폴더/loop")).unwrap();
        let entries = list(&[dir.0.join("폴더"), dir.0.join("b.txt")]).unwrap();
        let seen: Vec<_> = entries.iter().map(|e| (e.path.join("/"), e.size)).collect();
        assert_eq!(
            seen,
            [
                ("폴더".to_string(), None),
                ("폴더/안".to_string(), None),
                ("폴더/안/a.txt".to_string(), Some(3)),
                ("b.txt".to_string(), Some(0)),
            ]
        );
        assert!(entries.iter().all(|e| e.mtime.is_some()));
        let missing = list(&[dir.0.join("gone.txt")]).unwrap_err();
        assert!(missing.contains("gone.txt"), "{missing}");
    }

    #[test]
    fn files_keep_their_id_until_they_are_copied_again() {
        let files = Files::default();
        let paths = || vec![PathBuf::from("b.txt")];
        let first = files.offer(1, paths());
        assert_eq!(first["count"], 1);
        assert_eq!(files.offer(1, paths()), first);
        assert_ne!(files.offer(2, paths())["id"], first["id"]);
    }

    #[test]
    fn a_change_deep_in_a_folder_is_another_paste() {
        let dir = Temp::new("deep");
        let print = || fingerprint(&list(&[dir.0.join("폴더")]).unwrap());
        let first = print();
        assert_eq!(print(), first);
        fs::write(dir.0.join("폴더/안/a.txt"), b"changed").unwrap();
        assert_ne!(print(), first);
    }

    #[test]
    fn files_of_one_name_get_a_number() {
        let dir = Temp::new("names");
        fs::write(dir.0.join("폴더/B.txt"), b"other").unwrap();
        let paths = [
            dir.0.join("b.txt"),
            dir.0.join("폴더/B.txt"),
            dir.0.join("b.txt"),
        ];
        let entries = list(&paths).unwrap();
        let names: Vec<_> = entries.iter().map(|e| e.path.join("/")).collect();
        assert_eq!(names, ["b.txt", "B (2).txt", "b (3).txt"]);
    }

    #[test]
    fn a_frame_is_a_line_of_json_and_the_bytes() {
        let framed = frame(json!({ "path": ["a"], "offset": 0 }), b"x\ny");
        assert_eq!(framed, b"{\"offset\":0,\"path\":[\"a\"]}\nx\ny");
        assert_ne!(new_batch(), new_batch());
    }
}
