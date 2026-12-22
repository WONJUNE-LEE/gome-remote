//! The app's only setting: the gateway's origin, in gateway.json. It is not a secret, and it
//! is validated again whenever it is read.

use std::{fs, io, path::Path};

use url::Url;

const BAD_ADDRESS: &str = "서버 주소를 확인해 주세요.";

/// The origin of what the user typed: an https://….ts.net address (the scheme may be left
/// out), or http://127.0.0.1:<port> for development.
pub fn gateway_origin(raw: &str) -> Result<String, String> {
    let text = raw.trim();
    let has_scheme = text.split_once("://").is_some_and(|(scheme, _)| {
        scheme.starts_with(|c: char| c.is_ascii_alphabetic())
            && scheme
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "+.-".contains(c))
    });
    let url = if has_scheme {
        Url::parse(text)
    } else {
        Url::parse(&format!("https://{text}"))
    }
    .map_err(|_| BAD_ADDRESS)?;
    let host = url.host_str().unwrap_or_default();
    let tailnet =
        url.scheme() == "https" && host.len() > ".ts.net".len() && host.ends_with(".ts.net");
    let loopback = url.scheme() == "http" && host == "127.0.0.1" && url.port().is_some();
    if !tailnet && !loopback {
        return Err("Tailscale HTTPS 주소(…ts.net)를 입력해주세요.".into());
    }
    // Every label must be non-empty and neither start nor end with "-".
    let label = |l: &str| {
        !l.is_empty()
            && !l.starts_with('-')
            && !l.ends_with('-')
            && l.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
    };
    if tailnet && !host.split('.').all(label) {
        return Err(BAD_ADDRESS.into());
    }
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some_and(|q| !q.is_empty())
        || url.fragment().is_some_and(|f| !f.is_empty())
        || url.path() != "/"
    {
        return Err("서버 주소만 입력해주세요.".into());
    }
    Ok(url.origin().ascii_serialization())
}

/// The saved origin, or "" when nothing valid is saved.
pub fn load(file: &Path) -> String {
    let saved = fs::read(file)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok());
    saved
        .as_ref()
        .and_then(|value| value["gateway"].as_str())
        .and_then(|origin| gateway_origin(origin).ok())
        .unwrap_or_default()
}

pub fn save(file: &Path, origin: &str) -> io::Result<()> {
    if let Some(directory) = file.parent() {
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder.create(directory)?;
    }
    let temp = file.with_extension("json.tmp");
    fs::write(
        &temp,
        format!("{}\n", serde_json::json!({ "gateway": origin })),
    )?;
    fs::rename(temp, file)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_tailnet_and_loopback_origins_only() {
        let ok = |raw: &str, origin: &str| assert_eq!(gateway_origin(raw).as_deref(), Ok(origin));
        ok(
            " Host.Tailnet.ts.net:8450 ",
            "https://host.tailnet.ts.net:8450",
        );
        ok(
            "https://host.tailnet.ts.net:443/",
            "https://host.tailnet.ts.net",
        );
        ok("http://127.0.0.1:38991", "http://127.0.0.1:38991");
        for bad in [
            "",
            "example.com",
            "http://host.tailnet.ts.net",
            "http://127.0.0.1",
            "http://localhost:38991",
            "https://.ts.net",
            "https://-a.tailnet.ts.net",
            "https://a..ts.net",
            "https://user@host.tailnet.ts.net",
            "https://host.tailnet.ts.net/path",
            "https://host.tailnet.ts.net/?q=1",
            "https://host.tailnet.ts.net/#x",
            "ftp://host.tailnet.ts.net",
            "https://host.tailnet.ts.net.evil.example",
        ] {
            assert!(gateway_origin(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn reads_the_file_the_electron_app_wrote() {
        let dir = std::env::temp_dir().join(format!("gome-remote-address-{}", std::process::id()));
        let file = dir.join("gateway.json");
        assert_eq!(load(&file), "");
        save(&file, "https://host.tailnet.ts.net:8450").unwrap();
        assert_eq!(
            fs::read_to_string(&file).unwrap(),
            "{\"gateway\":\"https://host.tailnet.ts.net:8450\"}\n"
        );
        assert_eq!(load(&file), "https://host.tailnet.ts.net:8450");
        fs::write(&file, "{\"gateway\":\"https://evil.example\"}").unwrap();
        assert_eq!(load(&file), "");
        fs::remove_dir_all(dir).unwrap();
    }
}
