//! Content-addressed disk cache for raw source data ("good-citizen caching").
//!
//! Layout (under the cache root):
//!
//! ```text
//! objects/<first 2 hex of key>/<key>           object body
//! objects/<first 2 hex of key>/<key>.meta.json metadata sidecar
//! ```
//!
//! The key is the SHA-256 (hex) of the source URL, so the same URL always maps
//! to the same entry and different URLs never collide. Bodies are written
//! atomically (temp file + rename), so readers never observe partial data.
//!
//! Freshness is decided by the caller (per-data-source TTLs live in a later
//! chunk); this module only answers "is this entry fresh / stale / missing"
//! and stores metadata needed for conditional GETs (ETag / Last-Modified).

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Metadata sidecar stored next to each cached object.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CacheMeta {
    /// The source URL this entry was fetched from.
    pub url: String,
    /// Unix seconds when the body was last confirmed fresh (200 or 304).
    pub fetched_at: i64,
    /// Entity tag for `If-None-Match` revalidation, if the server sent one.
    pub etag: Option<String>,
    /// Last-Modified value for `If-Modified-Since` revalidation, if sent.
    pub last_modified: Option<String>,
    /// Content-Type reported by the server, if any.
    pub content_type: Option<String>,
    /// Body size in bytes.
    pub size: u64,
}

/// Result of a freshness lookup.
#[derive(Debug)]
pub enum CacheHit {
    /// Entry exists and is younger than the requested max age: serve without
    /// touching the network.
    Fresh { meta: CacheMeta, path: PathBuf },
    /// Entry exists but is older than the max age: revalidate (conditional
    /// GET) or serve stale on failure.
    Stale { meta: CacheMeta, path: PathBuf },
    /// No usable entry (missing, corrupt meta, or missing body).
    Miss,
}

impl CacheHit {
    pub fn is_fresh(&self) -> bool {
        matches!(self, CacheHit::Fresh { .. })
    }

    pub fn is_stale(&self) -> bool {
        matches!(self, CacheHit::Stale { .. })
    }

    pub fn meta(&self) -> Option<&CacheMeta> {
        match self {
            CacheHit::Fresh { meta, .. } | CacheHit::Stale { meta, .. } => Some(meta),
            CacheHit::Miss => None,
        }
    }
}

/// A disk cache rooted at a directory.
#[derive(Debug, Clone)]
pub struct DiskCache {
    root: PathBuf,
}

pub fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Platform-appropriate default cache root.
///
/// * macOS:   `~/Library/Caches/radard`
/// * Windows: `%LOCALAPPDATA%\radard\cache`
/// * other:   `$XDG_CACHE_HOME/radard` or `~/.cache/radard`
///
/// Overridden by the `RADARD_CACHE_DIR` environment variable when set.
pub fn default_root() -> PathBuf {
    if let Ok(dir) = std::env::var("RADARD_CACHE_DIR") {
        if !dir.is_empty() {
            return PathBuf::from(dir);
        }
    }
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .unwrap_or_else(|_| ".".to_string());

    #[cfg(target_os = "macos")]
    return PathBuf::from(home)
        .join("Library")
        .join("Caches")
        .join("radard");

    #[cfg(target_os = "windows")]
    {
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            return PathBuf::from(local).join("radard").join("cache");
        }
        return PathBuf::from(home).join(".cache").join("radard");
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        if let Ok(xdg) = std::env::var("XDG_CACHE_HOME") {
            if !xdg.is_empty() {
                return PathBuf::from(xdg).join("radard");
            }
        }
        PathBuf::from(home).join(".cache").join("radard")
    }
}

impl DiskCache {
    /// Open (creating if needed) a cache rooted at `root`.
    pub fn at(root: impl Into<PathBuf>) -> io::Result<Self> {
        let root = root.into();
        fs::create_dir_all(root.join("objects"))?;
        Ok(Self { root })
    }

    /// Open the default cache (see [`default_root`]).
    pub fn open() -> io::Result<Self> {
        Self::at(default_root())
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// SHA-256 hex key for a URL.
    pub fn key(url: &str) -> String {
        let mut hasher = Sha256::new();
        hasher.update(url.as_bytes());
        hex::encode(hasher.finalize())
    }

    fn object_path(&self, url: &str) -> PathBuf {
        let key = Self::key(url);
        self.root.join("objects").join(&key[..2]).join(&key)
    }

    fn meta_path(&self, url: &str) -> PathBuf {
        let mut path = self.object_path(url);
        let name = format!(
            "{}.meta.json",
            path.file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("object")
        );
        path.set_file_name(name);
        path
    }

    /// Read the metadata sidecar for `url`, if present and parseable.
    pub fn meta(&self, url: &str) -> Option<CacheMeta> {
        let text = fs::read_to_string(self.meta_path(url)).ok()?;
        serde_json::from_str(&text).ok()
    }

    /// Freshness lookup: `Fresh` if the entry is younger than `max_age`,
    /// `Stale` otherwise, `Miss` if there is no usable entry.
    pub fn lookup(&self, url: &str, max_age: Duration) -> io::Result<CacheHit> {
        let Some(meta) = self.meta(url) else {
            return Ok(CacheHit::Miss);
        };
        let path = self.object_path(url);
        if !path.exists() {
            // Meta without a body: treat as a miss (a later store() repairs it).
            return Ok(CacheHit::Miss);
        }
        let age = Duration::from_secs(now_unix().saturating_sub(meta.fetched_at) as u64);
        Ok(if age < max_age {
            CacheHit::Fresh { meta, path }
        } else {
            CacheHit::Stale { meta, path }
        })
    }

    /// Read a cached body from disk.
    pub fn read_body(&self, url: &str) -> io::Result<Vec<u8>> {
        fs::read(self.object_path(url))
    }

    /// Store a body plus its revalidation metadata, atomically.
    pub fn store(
        &self,
        url: &str,
        body: &[u8],
        etag: Option<&str>,
        last_modified: Option<&str>,
        content_type: Option<&str>,
    ) -> io::Result<()> {
        let meta = CacheMeta {
            url: url.to_string(),
            fetched_at: now_unix(),
            etag: etag.map(str::to_owned),
            last_modified: last_modified.map(str::to_owned),
            content_type: content_type.map(str::to_owned),
            size: body.len() as u64,
        };
        let obj = self.object_path(url);
        if let Some(parent) = obj.parent() {
            fs::create_dir_all(parent)?;
        }
        write_atomic(&obj, body)?;
        let encoded = serde_json::to_vec_pretty(&meta).map_err(io::Error::other)?;
        write_atomic(self.meta_path(url), &encoded)
    }

    /// Mark an existing entry as freshly revalidated (after a 304).
    pub fn touch(&self, url: &str) -> io::Result<()> {
        let Some(mut meta) = self.meta(url) else {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                format!("no cache entry for {url}"),
            ));
        };
        meta.fetched_at = now_unix();
        let encoded = serde_json::to_vec_pretty(&meta).map_err(io::Error::other)?;
        write_atomic(self.meta_path(url), &encoded)
    }

    /// Delete entries whose `fetched_at` is older than `max_age`.
    /// Returns the number of entries removed.
    pub fn prune(&self, max_age: Duration) -> io::Result<usize> {
        let objects = self.root.join("objects");
        let now = now_unix();
        let mut removed = 0usize;
        let shards = match fs::read_dir(&objects) {
            Ok(dir) => dir,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(0),
            Err(e) => return Err(e),
        };
        for shard in shards {
            let shard = shard?;
            if !shard.file_type()?.is_dir() {
                continue;
            }
            for entry in fs::read_dir(shard.path())? {
                let entry = entry?;
                let path = entry.path();
                let Some(name) = path.file_name().and_then(|s| s.to_str()).map(str::to_owned)
                else {
                    continue;
                };
                let Some(stem) = name.strip_suffix(".meta.json") else {
                    continue;
                };
                let Ok(text) = fs::read_to_string(&path) else {
                    continue;
                };
                let Ok(meta) = serde_json::from_str::<CacheMeta>(&text) else {
                    continue;
                };
                let age = (now.saturating_sub(meta.fetched_at)) as u64;
                if age > max_age.as_secs() {
                    let body = path.with_file_name(stem);
                    let _ = fs::remove_file(&path);
                    let _ = fs::remove_file(&body);
                    removed += 1;
                }
            }
        }
        Ok(removed)
    }
}

/// Write `data` to `path` atomically: temp file in the same directory,
/// then rename over the target. Concurrent writers are last-writer-wins;
/// readers never see a partial file.
fn write_atomic(path: impl AsRef<Path>, data: &[u8]) -> io::Result<()> {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let path = path.as_ref();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "bad file name"))?;
    let tmp = path.with_file_name(format!(
        ".{file_name}.tmp-{}-{}",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::SeqCst)
    ));
    fs::write(&tmp, data)?;
    match fs::rename(&tmp, path) {
        Ok(()) => Ok(()),
        Err(e) => {
            let _ = fs::remove_file(&tmp);
            Err(e)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root(tag: &str) -> PathBuf {
        static N: AtomicU64 = AtomicU64::new(0);
        let mut p = std::env::temp_dir();
        p.push(format!(
            "radard-cache-test-{tag}-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::SeqCst)
        ));
        fs::create_dir_all(&p).unwrap();
        p
    }

    #[test]
    fn key_is_stable_and_url_specific() {
        let a = DiskCache::key("https://example.com/a.bin");
        let b = DiskCache::key("https://example.com/a.bin");
        let c = DiskCache::key("https://example.com/b.bin");
        assert_eq!(a, b);
        assert_ne!(a, c);
        assert_eq!(a.len(), 64);
    }

    #[test]
    fn store_then_lookup_is_fresh() {
        let root = temp_root("fresh");
        let cache = DiskCache::at(&root).unwrap();
        let url = "https://example.com/data.bin";
        assert!(matches!(
            cache.lookup(url, Duration::from_secs(60)).unwrap(),
            CacheHit::Miss
        ));

        cache
            .store(
                url,
                b"hello",
                Some("\"etag-1\""),
                Some("Wed, 01 Jan 2025 00:00:00 GMT"),
                Some("application/octet-stream"),
            )
            .unwrap();

        match cache.lookup(url, Duration::from_secs(60)).unwrap() {
            CacheHit::Fresh { meta, path } => {
                assert_eq!(meta.etag.as_deref(), Some("\"etag-1\""));
                assert_eq!(
                    meta.last_modified.as_deref(),
                    Some("Wed, 01 Jan 2025 00:00:00 GMT")
                );
                assert_eq!(
                    meta.content_type.as_deref(),
                    Some("application/octet-stream")
                );
                assert_eq!(meta.size, 5);
                assert_eq!(meta.url, url);
                assert!(path.exists());
            }
            other => panic!("expected Fresh, got {other:?}"),
        }
        assert_eq!(cache.read_body(url).unwrap(), b"hello");
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn zero_max_age_is_always_stale() {
        let root = temp_root("stale");
        let cache = DiskCache::at(&root).unwrap();
        let url = "https://example.com/data.bin";
        cache.store(url, b"x", None, None, None).unwrap();
        assert!(matches!(
            cache.lookup(url, Duration::from_secs(0)).unwrap(),
            CacheHit::Stale { .. }
        ));
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn touch_refreshes_fetched_at() {
        let root = temp_root("touch");
        let cache = DiskCache::at(&root).unwrap();
        let url = "https://example.com/data.bin";
        cache.store(url, b"x", None, None, None).unwrap();
        let before = cache.meta(url).unwrap().fetched_at;
        std::thread::sleep(Duration::from_millis(1100));
        cache.touch(url).unwrap();
        let after = cache.meta(url).unwrap().fetched_at;
        assert!(after >= before);
        // Body is untouched by touch.
        assert_eq!(cache.read_body(url).unwrap(), b"x");
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn missing_body_is_a_miss() {
        let root = temp_root("nobody");
        let cache = DiskCache::at(&root).unwrap();
        let url = "https://example.com/data.bin";
        cache.store(url, b"x", None, None, None).unwrap();
        fs::remove_file(cache.object_path(url)).unwrap();
        assert!(matches!(
            cache.lookup(url, Duration::from_secs(60)).unwrap(),
            CacheHit::Miss
        ));
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn corrupt_meta_is_a_miss() {
        let root = temp_root("corrupt");
        let cache = DiskCache::at(&root).unwrap();
        let url = "https://example.com/data.bin";
        cache.store(url, b"x", None, None, None).unwrap();
        fs::write(cache.meta_path(url), b"not json").unwrap();
        assert!(matches!(
            cache.lookup(url, Duration::from_secs(60)).unwrap(),
            CacheHit::Miss
        ));
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn prune_removes_only_old_entries() {
        let root = temp_root("prune");
        let cache = DiskCache::at(&root).unwrap();
        let old_url = "https://example.com/old.bin";
        let new_url = "https://example.com/new.bin";
        cache.store(old_url, b"old", None, None, None).unwrap();
        // Backdate the old entry.
        let mut meta = cache.meta(old_url).unwrap();
        meta.fetched_at -= 7200;
        let encoded = serde_json::to_vec_pretty(&meta).unwrap();
        write_atomic(cache.meta_path(old_url), &encoded).unwrap();
        cache.store(new_url, b"new", None, None, None).unwrap();

        let removed = cache.prune(Duration::from_secs(3600)).unwrap();
        assert_eq!(removed, 1);
        assert!(cache.meta(old_url).is_none());
        assert!(!cache.object_path(old_url).exists());
        assert!(cache.meta(new_url).is_some());
        fs::remove_dir_all(&root).ok();
    }
}
