//! Good-citizen fetching of raw source data through the disk cache.
//!
//! Rules implemented here (see docs/api-contract.md):
//!
//! 1. **Fresh cache → no request.** If an entry is younger than the caller's
//!    max age, serve it from disk without touching upstream at all.
//! 2. **Stale cache → conditional GET.** Send `If-None-Match` (ETag) and/or
//!    `If-Modified-Since` (Last-Modified) from the stored metadata.
//! 3. **304 → keep body, refresh timestamp.** No bytes transferred.
//! 4. **Error (network or HTTP) with a stale copy → serve stale.** Upstream
//!    outages must not take the app down, and we must not retry-hammer.
//! 5. **Identify ourselves.** A descriptive User-Agent on every request.
//!
//! TTLs are per-data-source policy and live with the caller for now; a
//! `ttls` policy table arrives with the source-specific chunks (NEXRAD / MRMS).

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{anyhow, Context, Result};
use bytes::Bytes;
use reqwest::header::{CONTENT_TYPE, ETAG, IF_MODIFIED_SINCE, IF_NONE_MATCH, LAST_MODIFIED};
use reqwest::StatusCode;
use tokio::sync::{Mutex, Notify};

use crate::cache::{CacheHit, CacheMeta, DiskCache};

/// One in-flight fetch, shared by concurrent callers for the same URL.
/// The leader runs the real fetch and stores the outcome; waiters wait on
/// `done` and then clone the stored result (a `Bytes` clone is a refcount
/// bump). Errors are shared as a message so waiters fail identically
/// instead of stampeding upstream with a second request.
#[derive(Debug)]
struct InFlight {
    result: Mutex<Option<Arc<Result<Fetched, String>>>>,
    done: Notify,
}

/// Descriptive User-Agent identifying this software (good-citizen rule 5).
/// TODO: point at the real repo/contact URL once it exists.
pub const USER_AGENT: &str = concat!(
    "radard/",
    env!("CARGO_PKG_VERSION"),
    " (+https://example.invalid/radard; public-domain radar data)"
);

/// Where a fetched body came from — useful for logging and later metrics.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    /// Served from a fresh cache entry; no network request was made.
    CacheFresh,
    /// Conditional GET answered 304 Not Modified; cached body kept.
    Revalidated304,
    /// Fetched from upstream (HTTP 2xx) and stored in the cache.
    Network,
    /// Upstream failed, but a stale cached copy was served instead.
    CacheStaleOnError,
}

/// A fetched body plus provenance.
#[derive(Debug, Clone)]
pub struct Fetched {
    pub url: String,
    pub bytes: Bytes,
    pub source: Source,
    /// Cache metadata known after the fetch (None only on a fresh Network
    /// hit where re-reading the sidecar would be wasteful).
    pub meta: Option<CacheMeta>,
}

/// Fetcher: an HTTP client + disk cache pair.
///
/// Clones share the same single-flight map, so concurrent `get()` calls
/// for one URL coalesce into a single upstream request (e.g. many tiles
/// of the same volume, or a frame and its bounds probe, all fetch the
/// same ~4 MB volume at once).
#[derive(Debug, Clone)]
pub struct Fetcher {
    client: reqwest::Client,
    cache: DiskCache,
    inflight: Arc<Mutex<HashMap<String, Arc<InFlight>>>>,
}

impl Fetcher {
    /// Build a fetcher with a sensible production client (UA, timeouts).
    pub fn new(cache: DiskCache) -> Result<Self> {
        let client = reqwest::Client::builder()
            .user_agent(USER_AGENT)
            .timeout(Duration::from_secs(60))
            .connect_timeout(Duration::from_secs(15))
            .build()
            .context("building HTTP client")?;
        Ok(Self {
            client,
            cache,
            inflight: Arc::new(Mutex::new(HashMap::new())),
        })
    }

    /// Build a fetcher around a caller-provided client (tests, tuning).
    pub fn with_client(client: reqwest::Client, cache: DiskCache) -> Self {
        Self {
            client,
            cache,
            inflight: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn cache(&self) -> &DiskCache {
        &self.cache
    }

    /// Fetch `url`, honoring cache freshness.
    ///
    /// `max_age` is how old a cached copy may be before we revalidate.
    /// Pass `Duration::ZERO` to always revalidate (still a conditional GET —
    /// cheap when upstream answers 304).
    ///
    /// Concurrent calls for the same URL coalesce (single-flight): only
    /// the first performs the fetch; the rest wait and share its result.
    pub async fn get(&self, url: &str, max_age: Duration) -> Result<Fetched> {
        let mut guard = self.inflight.lock().await;
        if let Some(existing) = guard.get(url) {
            // Waiter: share the leader's outcome.
            let existing = Arc::clone(existing);
            drop(guard);
            return Self::await_flight(&existing).await;
        }
        let flight = Arc::new(InFlight {
            result: Mutex::new(None),
            done: Notify::new(),
        });
        guard.insert(url.to_string(), Arc::clone(&flight));
        drop(guard);

        // Run the fetch detached from this caller's future. If the caller
        // is cancelled (e.g. the frontend's 30 s timeout aborts the HTTP
        // request and axum drops the handler), an inline leader would be
        // cancelled with it — leaving the flight in `inflight` forever
        // with no result and no notification, so every later `get()` for
        // this URL waited on `done` indefinitely. A spawned leader
        // always completes, stores its outcome, and notifies waiters.
        let leader = self.clone();
        let leader_url = url.to_string();
        let leader_flight = Arc::clone(&flight);
        tokio::spawn(async move {
            let result = leader.get_inner(&leader_url, max_age).await;
            let shared: Arc<Result<Fetched, String>> = match &result {
                Ok(f) => Arc::new(Ok(f.clone())),
                Err(e) => Arc::new(Err(e.to_string())),
            };
            *leader_flight.result.lock().await = Some(shared);
            // Remove before notifying so a new caller starts a fresh
            // fetch (and revalidates) rather than joining a completed
            // one.
            leader.inflight.lock().await.remove(&leader_url);
            leader_flight.done.notify_waiters();
        });
        Self::await_flight(&flight).await
    }

    /// Wait for a detached leader to publish its outcome. Cancelling
    /// this future does not cancel the leader.
    async fn await_flight(flight: &InFlight) -> Result<Fetched> {
        loop {
            // Subscribe before checking: notify_waiters does not store a permit.
            let done = flight.done.notified();
            if let Some(result) = flight.result.lock().await.clone() {
                return result.as_ref().clone().map_err(anyhow::Error::msg);
            }
            done.await;
        }
    }

    /// The good-citizen fetch flow, without single-flight coalescing.
    async fn get_inner(&self, url: &str, max_age: Duration) -> Result<Fetched> {
        // Rule 1: fresh entry → serve from disk, no request.
        let hit = self
            .cache
            .lookup(url, max_age)
            .with_context(|| format!("cache lookup for {url}"))?;
        if let CacheHit::Fresh { meta, .. } = hit {
            let bytes = self
                .cache
                .read_body(url)
                .with_context(|| format!("reading cached body for {url}"))?;
            return Ok(Fetched {
                url: url.to_string(),
                bytes: Bytes::from(bytes),
                source: Source::CacheFresh,
                meta: Some(meta),
            });
        }

        let stale_meta = match hit {
            CacheHit::Stale { meta, .. } => Some(meta),
            _ => None,
        };

        // Rule 2: conditional GET when we have anything to revalidate.
        let mut req = self.client.get(url);
        if let Some(meta) = &stale_meta {
            if let Some(etag) = &meta.etag {
                req = req.header(IF_NONE_MATCH, etag);
            }
            if let Some(lm) = &meta.last_modified {
                req = req.header(IF_MODIFIED_SINCE, lm);
            }
        }

        let resp = match req.send().await {
            Ok(resp) => resp,
            Err(err) => {
                // Rule 4: outage → serve stale rather than fail or hammer.
                if let Some(meta) = stale_meta {
                    let bytes = self.cache.read_body(url)?;
                    return Ok(self.stale_fetched(url, bytes, meta));
                }
                return Err(anyhow!(err)).with_context(|| format!("fetching {url}"));
            }
        };

        let status = resp.status();

        // Rule 3: 304 → body unchanged upstream; refresh our timestamp.
        if status == StatusCode::NOT_MODIFIED {
            let Some(meta) = stale_meta else {
                // We only send conditionals when we hold a copy, so this
                // means the cache vanished underneath us. Rare; treat as error.
                return Err(anyhow!(
                    "upstream answered 304 for {url} but no cached copy exists"
                ));
            };
            self.cache.touch(url)?;
            let bytes = self.cache.read_body(url)?;
            let mut meta = meta;
            meta.fetched_at = crate::cache::now_unix();
            return Ok(Fetched {
                url: url.to_string(),
                bytes: Bytes::from(bytes),
                source: Source::Revalidated304,
                meta: Some(meta),
            });
        }

        if !status.is_success() {
            // Rule 4 (HTTP errors): never cache error responses; serve stale
            // if we have one, otherwise surface the failure.
            if let Some(meta) = stale_meta {
                let bytes = self.cache.read_body(url)?;
                return Ok(self.stale_fetched(url, bytes, meta));
            }
            return Err(anyhow!("upstream returned {status} for {url}"));
        }

        // 2xx: store body + revalidation metadata, then serve.
        let etag = header_str(resp.headers(), ETAG);
        let last_modified = header_str(resp.headers(), LAST_MODIFIED);
        let content_type = header_str(resp.headers(), CONTENT_TYPE);
        let bytes = resp.bytes().await.context("reading response body")?;
        self.cache
            .store(
                url,
                &bytes,
                etag.as_deref(),
                last_modified.as_deref(),
                content_type.as_deref(),
            )
            .with_context(|| format!("caching body for {url}"))?;
        Ok(Fetched {
            url: url.to_string(),
            bytes,
            source: Source::Network,
            meta: None,
        })
    }

    fn stale_fetched(&self, url: &str, bytes: Vec<u8>, meta: CacheMeta) -> Fetched {
        Fetched {
            url: url.to_string(),
            bytes: Bytes::from(bytes),
            source: Source::CacheStaleOnError,
            meta: Some(meta),
        }
    }
}

fn header_str(
    headers: &reqwest::header::HeaderMap,
    name: reqwest::header::HeaderName,
) -> Option<String> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned)
}
