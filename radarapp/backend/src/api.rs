//! HTTP service: the axum skeleton from `docs/api-contract.md`.
//!
//! Endpoints (lowest-tilt reflectivity and radial velocity, per `docs/mvp-scope.md`):
//!
//! * `GET /api/radars` — site registry (all sites, or the nearest one when
//!   `?lat=`/`?lon=` are given).
//! * `GET /api/frames?product=reflectivity&radar=KDDC&limit=6` — the most
//!   recent volumes for a site, newest first, with frame URLs.
//! * `GET /api/frame.png?product=velocity&radar=KDDC&time=…` — a
//!   georeferenced PNG for one volume. Frames are immutable by time, so
//!   rendered PNGs are cached on disk and served with ETag / Last-Modified
//!   conditional-request support.
//!
//! Frame bounds in `/api/frames` are the exact extent of each volume's
//! lowest tilt for the requested product (decode-only, cached in the
//! frame cache);
//! the site's nominal 230 km coverage extent is only a fallback when a
//! volume cannot be decoded.

use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use anyhow::{anyhow, Context};
use axum::{
    extract::{Query, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use chrono::{DateTime, TimeZone, Utc};
use nexrad::model::geo::RadarCoordinateSystem;
use serde::{Deserialize, Serialize};

use crate::cache::DiskCache;
use crate::fetch::Fetcher;
use nexrad::model::data::Product;

use crate::render::{
    load_scan, render_frame_from_scan, render_projected_frame, render_tile_from_scan, Bounds,
    FrameProjection, TILE_SIZE,
};
use crate::sources::{fetch_scan, latest_scan, list_scans, validate_site, ScanRef};

/// Shared service state.
#[derive(Clone)]
pub struct AppState {
    pub fetcher: Fetcher,
    /// Disk cache for rendered PNGs, keyed by a synthetic `radard://frame`
    /// URL string (see [`frame_cache_key`]). Kept separate from the raw-data
    /// cache so frame eviction never touches upstream bodies.
    pub frame_cache: DiskCache,
    /// Decoded-volume cache shared across tile requests (see
    /// [`DecodeCache`]).
    pub decoded: DecodeCache,
    /// Single-flight rendered-PNG production (see [`RenderFlights`]).
    pub renders: RenderFlights,
    /// Warm runs in flight, keyed by `radar|product|hours|limit|size`, so a
    /// repeated `/api/warm` for the same window joins the running
    /// warm instead of starting a second one.
    pub warming: WarmJobs,
}

/// Warm runs in flight, each with a cancellation flag its tasks
/// check per scan. A warm for another station must not keep
/// rendering (and decoding volumes, evicting the decoded-volume
/// cache) after the user has switched away: foreground tiles for
/// the new station queue behind it through the shared render
/// semaphore. Starting a warm for one radar cancels every warm
/// for a different radar; `/api/warm/cancel` does the same on a
/// station change, before the new station's warm even starts.
#[derive(Clone, Default)]
pub struct WarmJobs {
    inner: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
}

impl WarmJobs {
    /// Register `key`; returns its cancel flag, or `None` if a warm
    /// for `key` is already running.
    fn start(&self, key: &str) -> Option<Arc<AtomicBool>> {
        let mut jobs = self.inner.lock().ok()?;
        if jobs.contains_key(key) {
            return None;
        }
        let flag = Arc::new(AtomicBool::new(false));
        jobs.insert(key.to_string(), Arc::clone(&flag));
        Some(flag)
    }

    /// Cancel every running warm except those for `radar` (keys are
    /// `radar|product|hours|limit|size`).
    fn cancel_others(&self, radar: &str) {
        if let Ok(jobs) = self.inner.lock() {
            for (key, flag) in jobs.iter() {
                if key.split('|').next() != Some(radar) {
                    flag.store(true, Ordering::Relaxed);
                }
            }
        }
    }

    /// Forget `key`, but only if it still maps to `flag` (a newer
    /// warm for the same key must not be forgotten by an older run
    /// finishing late).
    fn finish(&self, key: &str, flag: &Arc<AtomicBool>) {
        if let Ok(mut jobs) = self.inner.lock() {
            if jobs.get(key).is_some_and(|f| Arc::ptr_eq(f, flag)) {
                jobs.remove(key);
            }
        }
    }
}

/// Decoded Level II volumes, shared by all tile requests for the same
/// volume. A frame is ~10-100 tiles and each used to decode the whole
/// ~4 MB volume independently (0.3 s each in release); the decode now
/// happens once per volume and only the 256x256 render is per tile.
/// Bounded (most recent [`MAX_DECODED`] volumes) because a decoded
/// scan is far larger than its raw bytes. Single-flight, like
/// [`Fetcher`](crate::fetch::Fetcher): a burst of tiles for one
/// uncached volume triggers one fetch + decode, not one per tile.
#[derive(Clone, Default)]
pub struct DecodeCache {
    inner: Arc<DecodeCacheInner>,
}

#[derive(Debug, Default)]
struct DecodeCacheInner {
    entries: tokio::sync::Mutex<HashMap<String, Arc<nexrad::model::data::Scan>>>,
    order: tokio::sync::Mutex<VecDeque<String>>,
    inflight: tokio::sync::Mutex<HashMap<String, Arc<DecodeInFlight>>>,
}

const MAX_DECODED: usize = 16;

#[derive(Debug)]
struct DecodeInFlight {
    result: tokio::sync::Mutex<Option<Arc<Result<Arc<nexrad::model::data::Scan>, String>>>>,
    done: tokio::sync::Notify,
}

impl DecodeCache {
    pub fn new() -> Self {
        Self::default()
    }

    async fn get(
        &self,
        fetcher: &Fetcher,
        scan: &ScanRef,
    ) -> anyhow::Result<Arc<nexrad::model::data::Scan>> {
        let inner = &*self.inner;
        let key = format!("{}|{}", scan.site, scan.time.to_rfc3339());
        let mut guard = inner.inflight.lock().await;
        if let Some(existing) = guard.get(&key) {
            let existing = Arc::clone(existing);
            drop(guard);
            return Self::await_flight(&existing).await;
        }
        let hit = inner.entries.lock().await.get(&key).cloned();
        if let Some(hit) = hit {
            let mut order = inner.order.lock().await;
            if let Some(pos) = order.iter().position(|k| k == &key) {
                order.remove(pos);
            }
            order.push_back(key);
            return Ok(hit);
        }
        let flight = Arc::new(DecodeInFlight {
            result: tokio::sync::Mutex::new(None),
            done: tokio::sync::Notify::new(),
        });
        guard.insert(key.clone(), Arc::clone(&flight));
        drop(guard);
        // Detached leader, as in `Fetcher::get`: if this tile request is
        // cancelled mid-decode, an inline leader would leave the flight
        // orphaned and every later tile for the volume would hang.
        let leader_inner = Arc::clone(&self.inner);
        let leader_fetcher = fetcher.clone();
        let leader_scan = scan.clone();
        let leader_key = key.clone();
        let leader_flight = Arc::clone(&flight);
        tokio::spawn(async move {
            let result: anyhow::Result<Arc<nexrad::model::data::Scan>> = async {
                let fetched = fetch_scan(&leader_fetcher, &leader_scan).await?;
                let decoded =
                    tokio::task::spawn_blocking(move || load_scan(fetched.bytes.to_vec()))
                        .await
                        .map_err(|e| anyhow!("decode task failed: {e}"))??;
                let decoded = Arc::new(decoded);
                {
                    let mut entries = leader_inner.entries.lock().await;
                    let mut order = leader_inner.order.lock().await;
                    entries.insert(leader_key.clone(), Arc::clone(&decoded));
                    order.push_back(leader_key.clone());
                    while entries.len() > MAX_DECODED {
                        if let Some(oldest) = order.pop_front() {
                            entries.remove(&oldest);
                        } else {
                            break;
                        }
                    }
                }
                Ok(decoded)
            }
            .await;
            let shared: Arc<Result<Arc<nexrad::model::data::Scan>, String>> = match &result {
                Ok(s) => Arc::new(Ok(Arc::clone(s))),
                Err(e) => Arc::new(Err(e.to_string())),
            };
            *leader_flight.result.lock().await = Some(shared);
            leader_inner.inflight.lock().await.remove(&leader_key);
            leader_flight.done.notify_waiters();
        });
        Self::await_flight(&flight).await
    }

    /// Wait for a detached leader to publish its outcome. Cancelling
    /// this future does not cancel the leader.
    async fn await_flight(
        flight: &DecodeInFlight,
    ) -> anyhow::Result<Arc<nexrad::model::data::Scan>> {
        loop {
            // Subscribe before checking: notify_waiters does not store a permit.
            let done = flight.done.notified();
            if let Some(result) = flight.result.lock().await.clone() {
                return result.as_ref().clone().map_err(anyhow::Error::msg);
            }
            done.await;
        }
    }
}

/// Rendered-PNG single-flight, shared by `frame_png`, `tile_png`
/// and the background warmers.
///
/// A scrub drag makes the same tile or whole-frame PNG requested
/// several times at once — MapLibre's tile loader, the frontend
/// prefetcher and the placeholder image all fetch the same URL —
/// and without coalescing every duplicate decoded and rendered the
/// volume independently. The first requester (the leader) renders
/// and stores the PNG; concurrent requesters for the same cache key
/// wait and share the leader's bytes. The leader runs detached (as
/// in [`Fetcher`](crate::fetch::Fetcher) and [`DecodeCache`]) so a
/// cancelled client request cannot orphan it.
///
/// Rendering is also bounded by a semaphore (CPU cores, 4..=16): the
/// warmers and foreground handlers all render through here, and
/// unbounded `spawn_blocking` work starved the tiles the user was
/// actually looking at.
#[derive(Clone)]
pub struct RenderFlights {
    inner: Arc<RenderFlightsInner>,
}

struct RenderFlightsInner {
    inflight: tokio::sync::Mutex<HashMap<String, Arc<RenderFlight>>>,
    semaphore: Arc<tokio::sync::Semaphore>,
}

type RenderResult = Result<(Vec<u8>, Option<Bounds>), (StatusCode, String)>;

#[derive(Debug)]
struct RenderFlight {
    result: tokio::sync::Mutex<Option<Arc<RenderResult>>>,
    done: tokio::sync::Notify,
}

type RenderFuture = Pin<Box<dyn Future<Output = Result<Vec<u8>, (StatusCode, String)>> + Send>>;

impl Default for RenderFlights {
    fn default() -> Self {
        Self::new()
    }
}

impl RenderFlights {
    pub fn new() -> Self {
        let capacity = std::thread::available_parallelism()
            .map(|n| n.get().clamp(4, 16))
            .unwrap_or(4);
        Self {
            inner: Arc::new(RenderFlightsInner {
                inflight: tokio::sync::Mutex::new(HashMap::new()),
                semaphore: Arc::new(tokio::sync::Semaphore::new(capacity)),
            }),
        }
    }

    /// Take a render slot for one `spawn_blocking` render. Callers
    /// acquire this only around the render itself, never around
    /// listing/fetch/decode: those run on the blocking pool and are
    /// shared through [`DecodeCache`], so gating them behind the
    /// render semaphore serialized every volume decode through 4-8
    /// permits and let warm/bounds work queue foreground tiles
    /// behind decodes they had nothing to do with.
    pub async fn acquire_render(&self) -> tokio::sync::OwnedSemaphorePermit {
        Arc::clone(&self.inner.semaphore)
            .acquire_owned()
            .await
            .expect("render semaphore is never closed")
    }

    /// Render `key` once, sharing the outcome with concurrent
    /// callers. `produce` renders *and* stores the PNG in the disk
    /// cache before returning its bytes. Only the leader runs
    /// `produce`; waiters share its result without consuming
    /// capacity.
    pub async fn coalesced(
        &self,
        key: String,
        produce: RenderFuture,
    ) -> Result<Vec<u8>, (StatusCode, String)> {
        self.coalesced_with_bounds(key, async move { Ok((produce.await?, None)) })
            .await
            .map(|(png, _)| png)
    }

    async fn coalesced_with_bounds(
        &self,
        key: String,
        produce: impl Future<Output = RenderResult> + Send + 'static,
    ) -> RenderResult {
        let inner = &*self.inner;
        let mut guard = inner.inflight.lock().await;
        if let Some(existing) = guard.get(&key) {
            let existing = Arc::clone(existing);
            drop(guard);
            return Self::await_flight(&existing).await;
        }
        let flight = Arc::new(RenderFlight {
            result: tokio::sync::Mutex::new(None),
            done: tokio::sync::Notify::new(),
        });
        guard.insert(key.clone(), Arc::clone(&flight));
        drop(guard);
        let leader_inner = Arc::clone(&self.inner);
        let leader_key = key.clone();
        let leader_flight = Arc::clone(&flight);
        tokio::spawn(async move {
            let shared = Arc::new(produce.await);
            *leader_flight.result.lock().await = Some(shared);
            leader_inner.inflight.lock().await.remove(&leader_key);
            leader_flight.done.notify_waiters();
        });
        Self::await_flight(&flight).await
    }

    async fn await_flight(flight: &RenderFlight) -> RenderResult {
        loop {
            // Subscribe before checking: notify_waiters does not store a permit.
            let done = flight.done.notified();
            if let Some(result) = flight.result.lock().await.clone() {
                return result.as_ref().clone();
            }
            done.await;
        }
    }
}

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/healthz", get(healthz))
        .route("/api/radars", get(list_radars))
        .route("/api/frames", get(list_frames))
        .route("/api/warm", get(warm_frames))
        .route("/api/warm/cancel", get(cancel_warm))
        .route("/api/frame.png", get(frame_png))
        .route("/tiles/{product}/{radar}/{z}/{x}/{*tail}", get(tile_png))
        .with_state(Arc::new(state))
}

async fn healthz() -> Json<serde_json::Value> {
    Json(serde_json::json!({ "status": "ok" }))
}

// --- /api/radars -----------------------------------------------------------

#[derive(Debug, Deserialize)]
struct RadarsQuery {
    lat: Option<f64>,
    lon: Option<f64>,
    /// Probe every site's liveness (see `list_radars`); default off
    /// because a cold cache means ~170 upstream listings.
    probe: Option<bool>,
}

#[derive(Debug, Serialize)]
struct RadarDto {
    id: String,
    /// "Dulles, VA" style display name.
    name: String,
    lat: f64,
    lon: f64,
    /// Liveness from the newest volume's age (see [`liveness_status`]),
    /// or `"unknown"` when the site was not probed.
    status: &'static str,
}

fn radar_dto(entry: &nexrad::model::meta::registry::SiteEntry) -> RadarDto {
    RadarDto {
        id: entry.id.to_string(),
        name: match entry.state {
            Some(state) => format!("{}, {state}", entry.city),
            None => entry.city.to_string(),
        },
        lat: entry.latitude,
        lon: entry.longitude,
        status: "unknown",
    }
}

/// Liveness from a site's newest volume age: a healthy WSR-88D scans
/// roughly every 4–6 min, so 15 min is comfortably live and an hour is
/// clearly stale. `None` (no volume found / upstream error) is offline.
pub fn liveness_status(latest: Option<DateTime<Utc>>, now: DateTime<Utc>) -> &'static str {
    let Some(latest) = latest else {
        return "offline";
    };
    let age = now.signed_duration_since(latest);
    if age.num_minutes() <= 15 {
        "online"
    } else if age.num_minutes() <= 60 {
        "stale"
    } else {
        "offline"
    }
}

/// Probe one site's liveness via the (cached) bucket listing. Never
/// fails the response: an upstream error just means `"offline"`.
async fn probe_status(fetcher: &Fetcher, site: &str) -> &'static str {
    liveness_status(
        latest_scan(fetcher, site).await.ok().map(|s| s.time),
        Utc::now(),
    )
}

async fn list_radars(State(state): State<Arc<AppState>>, Query(q): Query<RadarsQuery>) -> Response {
    match (q.lat, q.lon) {
        (Some(lat), Some(lon)) => {
            if !(-90.0..=90.0).contains(&lat) || !(-180.0..=180.0).contains(&lon) {
                return api_error(StatusCode::BAD_REQUEST, "lat/lon out of range");
            }
            match nexrad::model::meta::registry::nearest_site(lat, lon) {
                Some(entry) => {
                    // The nearest site is the one the caller is about to
                    // use, so probing its single listing is worth it.
                    let mut dto = radar_dto(entry);
                    dto.status = probe_status(&state.fetcher, &dto.id).await;
                    Json(serde_json::json!([dto])).into_response()
                }
                None => api_error(StatusCode::NOT_FOUND, "no radar sites available"),
            }
        }
        (None, None) if q.probe.unwrap_or(false) => {
            // Opt-in bulk probe (expensive on a cold cache: ~170 listings,
            // so bounded concurrency and the listing cache does the rest).
            let semaphore = Arc::new(tokio::sync::Semaphore::new(8));
            let mut handles = Vec::new();
            for entry in nexrad::model::meta::registry::sites() {
                let fetcher = state.fetcher.clone();
                let sem = Arc::clone(&semaphore);
                let id = entry.id.to_string();
                handles.push(tokio::spawn(async move {
                    let _permit = sem.acquire_owned().await.ok();
                    let status = probe_status(&fetcher, &id).await;
                    (id, status)
                }));
            }
            let mut by_id: HashMap<String, &'static str> = HashMap::new();
            for handle in handles {
                if let Ok((id, status)) = handle.await {
                    by_id.insert(id, status);
                }
            }
            let mut radars: Vec<RadarDto> = nexrad::model::meta::registry::sites()
                .iter()
                .map(radar_dto)
                .collect();
            for radar in &mut radars {
                if let Some(status) = by_id.get(&radar.id) {
                    radar.status = status;
                }
            }
            radars.sort_by(|a, b| a.id.cmp(&b.id));
            Json(serde_json::json!(radars)).into_response()
        }
        (None, None) => {
            let mut radars: Vec<RadarDto> = nexrad::model::meta::registry::sites()
                .iter()
                .map(radar_dto)
                .collect();
            radars.sort_by(|a, b| a.id.cmp(&b.id));
            Json(serde_json::json!(radars)).into_response()
        }
        _ => api_error(
            StatusCode::BAD_REQUEST,
            "lat and lon must be given together",
        ),
    }
}

// --- /api/frames -----------------------------------------------------------

#[derive(Debug, Deserialize)]
struct FramesQuery {
    /// Preview clients already fetch both ends, the middle and the quarters.
    #[serde(default)]
    preview: bool,
    product: Option<String>,
    radar: Option<String>,
    limit: Option<u32>,
    /// Trailing window ending now, in hours (1..=72). When set, scans
    /// are collected across as many UTC dates as the window spans
    /// (previously: today only, yesterday only if today was empty).
    hours: Option<u32>,
}

/// The newest `limit` scans within `[start, end]`, newest first.
/// Dedupes by timestamp (a date boundary can surface the same
/// volume twice if listings overlap) and sorts ascending first so
/// `take` after `rev` picks the newest, not the listing's last.
fn window_scans(
    mut scans: Vec<ScanRef>,
    start: DateTime<Utc>,
    end: DateTime<Utc>,
    limit: usize,
) -> Vec<ScanRef> {
    scans.sort_by_key(|s| s.time);
    scans.dedup_by_key(|s| s.time);
    scans
        .into_iter()
        .filter(|s| s.time >= start && s.time <= end)
        .rev()
        .take(limit)
        .collect()
}

#[derive(Debug, Serialize)]
struct FrameDto {
    time: String,
    url: String,
    bounds: Bounds,
    product: &'static str,
    radar: String,
}

/// Nominal coverage extent (230 km, the common maximum range) for a site.
/// Fallback only, for volumes whose exact extent cannot be decoded.
fn nominal_bounds(site_id: &str) -> Option<Bounds> {
    let entry = nexrad::model::meta::registry::site_by_id(site_id)?;
    let site = entry.to_site().ok()?;
    let extent = RadarCoordinateSystem::new(&site).sweep_extent(230.0);
    Some(Bounds::from(extent))
}

/// Only reflectivity and velocity are served; other moments are a
/// one-line addition here (and a matching colorbar in the frontend).
fn parse_product(raw: Option<&str>) -> Option<Product> {
    match raw.unwrap_or("reflectivity") {
        "reflectivity" => Some(Product::Reflectivity),
        "velocity" => Some(Product::Velocity),
        _ => None,
    }
}

async fn list_frames(State(state): State<Arc<AppState>>, Query(q): Query<FramesQuery>) -> Response {
    let Some(product) = parse_product(q.product.as_deref()) else {
        return api_error(
            StatusCode::BAD_REQUEST,
            "only product=reflectivity or velocity is supported",
        );
    };
    let Some(radar) = q.radar.as_deref() else {
        return api_error(StatusCode::BAD_REQUEST, "radar query parameter is required");
    };
    let site = match validate_site(radar) {
        Ok(s) => s,
        Err(e) => return api_error(StatusCode::BAD_REQUEST, &e.to_string()),
    };
    let hours = q.hours.map(|h| h.clamp(1, 72));
    // Without a window, keep the historical default (6, today only).
    // With one, `limit` is just a safety cap: a 24 h window at ~5 min
    // per volume holds ~290 scans, so allow up to 400.
    let limit = q
        .limit
        .unwrap_or(if hours.is_some() { 400 } else { 6 })
        .clamp(1, 400) as usize;

    let now = Utc::now();
    let scans = if let Some(hours) = hours {
        match collect_window(&state.fetcher, &site, hours, limit).await {
            Ok(s) => s,
            Err(e) => return api_error(StatusCode::BAD_GATEWAY, &e.to_string()),
        }
    } else {
        let today = now.date_naive();
        let mut scans = match list_scans(&state.fetcher, &site, today).await {
            Ok(s) => s,
            Err(e) => return api_error(StatusCode::BAD_GATEWAY, &e.to_string()),
        };
        if scans.is_empty() {
            if let Some(yesterday) = today.pred_opt() {
                scans = match list_scans(&state.fetcher, &site, yesterday).await {
                    Ok(s) => s,
                    Err(e) => return api_error(StatusCode::BAD_GATEWAY, &e.to_string()),
                };
            }
        }
        window_scans(scans, now - chrono::Duration::days(2), now, limit)
    };
    let Some(fallback) = nominal_bounds(&site) else {
        return api_error(StatusCode::NOT_FOUND, "unknown radar site");
    };

    // Exact bounds only when already cached. Decoding every volume in
    // the window just to place bounds blocked the whole listing for
    // ~a minute on a cold cache (a 24 h window is ~250 scans of ~4 MB),
    // even though the tile path never reads `bounds`. Uncached scans
    // get the nominal extent now and are warmed in the background;
    // the next listing for the site then reports exact bounds.
    let mut bounds_iter = Vec::with_capacity(scans.len());
    let mut uncached = Vec::new();
    for scan in &scans {
        match cached_bounds(&state.frame_cache, &scan.site, &scan.time, product) {
            Some(bounds) => bounds_iter.push(bounds),
            None => {
                bounds_iter.push(fallback);
                uncached.push(scan.clone());
            }
        }
    }
    if q.preview {
        // Start the next four decodes while the browser fetches its first
        // five. Skip busy slots instead of queuing work for old stations.
        static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
        for index in preview_warm_indices(scans.len()) {
            let scan = &scans[index];
            if !uncached.iter().any(|s| s.time == scan.time) {
                continue;
            }
            let Ok(permit) = SLOTS.try_acquire() else {
                break;
            };
            let state = Arc::clone(&state);
            let scan = scan.clone();
            tokio::spawn(async move {
                let _permit = permit;
                let _ = state.decoded.get(&state.fetcher, &scan).await;
            });
        }
    } else if !uncached.is_empty() {
        // Other API clients expect the newest bounds to be warmed first.
        tokio::spawn(async move {
            for scan in uncached.into_iter().take(MAX_WARM_SCANS) {
                let _ = exact_bounds(
                    &state.fetcher,
                    &state.decoded,
                    &state.frame_cache,
                    &scan,
                    product,
                )
                .await;
            }
        });
    }

    let frames: Vec<FrameDto> = scans
        .into_iter()
        .zip(bounds_iter)
        .map(|(scan, bounds)| {
            // `Z` form, not `+00:00`: a raw `+` in a query string decodes
            // as a space, which would break the frame.png time parse.
            let time = scan.time.format("%Y-%m-%dT%H:%M:%SZ").to_string();
            FrameDto {
                time: time.clone(),
                url: format!(
                    "/api/frame.png?product={}&radar={}&time={time}",
                    product.as_str(),
                    scan.site
                ),
                bounds,
                product: product.as_str(),
                radar: scan.site,
            }
        })
        .collect();
    Json(serde_json::json!(frames)).into_response()
}

/// How many uncached scans a listing warms exact bounds for in the
/// background (newest first). See the warmer in `list_frames`.
const MAX_WARM_SCANS: usize = 6;

/// Midpoints of the four remaining gaps, in the listing's newest-first
/// order. Short windows already fit in the first one or two batches.
fn preview_warm_indices(count: usize) -> impl Iterator<Item = usize> {
    let last = count.saturating_sub(1);
    let mid = last / 2;
    let quarters = [0, mid / 2, mid, (mid + last) / 2, last];
    (0..if count < 9 { 0 } else { 4 }).map(move |i| last - (quarters[i] + quarters[i + 1]) / 2)
}

/// All scans in the trailing `hours` window, newest first, across
/// every UTC date the window touches (1..=3 for hours <= 72).
async fn collect_window(
    fetcher: &Fetcher,
    site: &str,
    hours: u32,
    limit: usize,
) -> anyhow::Result<Vec<ScanRef>> {
    let end = Utc::now();
    let start = end - chrono::Duration::hours(hours as i64);
    let mut dates = Vec::new();
    let mut date = start.date_naive();
    while date <= end.date_naive() {
        dates.push(date);
        date = date.succ_opt().unwrap_or(date);
    }
    let mut all = Vec::new();
    for date in dates {
        all.extend(list_scans(fetcher, site, date).await?);
    }
    Ok(window_scans(all, start, end, limit))
}

#[derive(Debug, Deserialize)]
struct WarmQuery {
    product: Option<String>,
    radar: Option<String>,
    /// Trailing window in hours (default 24); clamped to 1..=72.
    hours: Option<u32>,
    /// Newest scans to warm (default 400); clamped to 1..=400.
    /// The frontend passes the loop cap (40) so warming covers
    /// exactly the frames on display, not the whole lookback.
    limit: Option<u32>,
    /// Whole-frame PNG size to pre-render (default 512, the
    /// frontend placeholder size, clamped to 256..=1024).
    size: Option<u32>,
}

/// `GET /api/warm?radar=KDDC&product=reflectivity&hours=24` —
/// pre-render the whole-frame PNG for every scan in the window into
/// the frame cache, in the background, so the frontend's placeholder
/// layer (and any later `frame.png` request) hits the disk cache
/// instead of decoding on first show. Tiles are still rendered on
/// demand (the frontend warms the viewport tiles itself). Returns
/// immediately; a repeated call for a window already warming is a
/// no-op.
async fn warm_frames(State(state): State<Arc<AppState>>, Query(q): Query<WarmQuery>) -> Response {
    let Some(product) = parse_product(q.product.as_deref()) else {
        return api_error(
            StatusCode::BAD_REQUEST,
            "only product=reflectivity or velocity is supported",
        );
    };
    let Some(radar) = q.radar.as_deref() else {
        return api_error(StatusCode::BAD_REQUEST, "radar query parameter is required");
    };
    let site = match validate_site(radar) {
        Ok(s) => s,
        Err(e) => return api_error(StatusCode::BAD_REQUEST, &e.to_string()),
    };
    let hours = q.hours.unwrap_or(24).clamp(1, 72);
    let limit = q.limit.unwrap_or(400).clamp(1, 400) as usize;
    let size = q.size.unwrap_or(512).clamp(256, 1024);
    let scans = match collect_window(&state.fetcher, &site, hours, limit).await {
        Ok(s) => s,
        Err(e) => return api_error(StatusCode::BAD_GATEWAY, &e.to_string()),
    };
    let key = format!("{site}|{}|{hours}|{limit}|{size}", product.as_str());
    let Some(cancel) = state.warming.start(&key) else {
        return Json(serde_json::json!({ "status": "already_warming", "total": scans.len() }))
            .into_response();
    };
    // The user has moved to this radar's window: any warm still
    // rendering another station's frames is now pure competition.
    state.warming.cancel_others(&site);
    let total = scans.len();
    let fetcher = state.fetcher.clone();
    let frame_cache = state.frame_cache.clone();
    let decoded = state.decoded.clone();
    let renders = state.renders.clone();
    let warming = state.warming.clone();
    let cancel = Arc::clone(&cancel);
    tokio::spawn(async move {
        // Background only: 2 at a time. Rendering goes through the
        // shared single-flight (and its bounded render slots) so a
        // warm racing a foreground placeholder request renders once.
        let semaphore = Arc::new(tokio::sync::Semaphore::new(2));
        let mut handles = Vec::with_capacity(scans.len());
        for scan in scans {
            let fetcher = fetcher.clone();
            let frame_cache = frame_cache.clone();
            let decoded = decoded.clone();
            let renders = renders.clone();
            let semaphore = Arc::clone(&semaphore);
            let site = site.clone();
            let cancel = Arc::clone(&cancel);
            handles.push(tokio::spawn(async move {
                if cancel.load(Ordering::Relaxed) {
                    return; // Superseded by a warm for another radar.
                }
                let _permit = semaphore.acquire_owned().await.ok();
                let key = frame_cache_key(&scan.site, &scan.time, product, size);
                if frame_cache.meta(&key).is_some() {
                    return; // Already rendered; the cache is immutable.
                }
                let scan_key = key.clone();
                let render_flights = renders.clone();
                let _ = renders
                    .coalesced(
                        key,
                        Box::pin(async move {
                            let decoded_scan = decoded
                                .get(&fetcher, &scan)
                                .await
                                .map_err(|e| (StatusCode::BAD_GATEWAY, e.to_string()))?;
                            let site = site.clone();
                            let frame = {
                                let _render_permit = render_flights.acquire_render().await;
                                tokio::task::spawn_blocking(move || {
                                    render_frame_from_scan(&decoded_scan, &site, product, size)
                                })
                                .await
                                .map_err(|e| {
                                    (StatusCode::BAD_GATEWAY, format!("render task failed: {e}"))
                                })?
                                .map_err(|e| (StatusCode::BAD_GATEWAY, e.to_string()))?
                            };
                            let _ = frame_cache.store(
                                &scan_key,
                                &frame.png,
                                Some(&frame_etag(&scan_key)),
                                Some(&http_date(&frame.time)),
                                Some("image/png"),
                            );
                            Ok(frame.png)
                        }),
                    )
                    .await;
            }));
        }
        for handle in handles {
            let _ = handle.await;
        }
        warming.finish(&key, &cancel);
    });
    Json(serde_json::json!({ "status": "warming", "total": total })).into_response()
}

#[derive(Debug, Deserialize)]
struct WarmCancelQuery {
    radar: Option<String>,
}

/// `GET /api/warm/cancel?radar=KDIX` — cancel every in-flight warm
/// except for `radar`. The frontend calls this on a station change:
/// the previous station's warm may still be rendering its window
/// while the new station's tiles are cold, and the new station's own
/// warm is not due until its preload lands.
async fn cancel_warm(State(state): State<Arc<AppState>>, Query(q): Query<WarmCancelQuery>) -> Response {
    let Some(radar) = q.radar.as_deref() else {
        return api_error(StatusCode::BAD_REQUEST, "radar query parameter is required");
    };
    let Ok(site) = validate_site(radar) else {
        return api_error(StatusCode::BAD_REQUEST, "unknown radar site");
    };
    state.warming.cancel_others(&site);
    Json(serde_json::json!({ "status": "cancelled_others", "radar": site })).into_response()
}

/// Cache key for a volume's exact bounds (JSON body in the frame cache).
pub fn frame_bounds_key(site: &str, time: &DateTime<Utc>, product: Product) -> String {
    format!(
        "radard://frame-bounds?product={}&radar={site}&time={}",
        product.as_str(),
        time.to_rfc3339()
    )
}

fn cached_bounds(
    cache: &DiskCache,
    site: &str,
    time: &DateTime<Utc>,
    product: Product,
) -> Option<Bounds> {
    let key = frame_bounds_key(site, time, product);
    cache.meta(&key)?;
    serde_json::from_slice(&cache.read_body(&key).ok()?).ok()
}

fn store_bounds(
    cache: &DiskCache,
    site: &str,
    time: &DateTime<Utc>,
    product: Product,
    bounds: &Bounds,
) {
    let Ok(body) = serde_json::to_vec(bounds) else {
        return;
    };
    let _ = cache.store(
        &frame_bounds_key(site, time, product),
        &body,
        None,
        None,
        Some("application/json"),
    );
}

/// Exact bounds for `scan`'s lowest `product` tilt, from the bounds
/// cache if present, else from the shared decoded-volume cache (so
/// the warmer never decodes a volume that the tile path already
/// decoded). `None` on any failure (caller falls back).
async fn exact_bounds(
    fetcher: &Fetcher,
    decoded: &DecodeCache,
    frame_cache: &DiskCache,
    scan: &ScanRef,
    product: Product,
) -> Option<Bounds> {
    if let Some(bounds) = cached_bounds(frame_cache, &scan.site, &scan.time, product) {
        return Some(bounds);
    }
    let decoded_scan = decoded.get(fetcher, scan).await.ok()?;
    let site = scan.site.clone();
    let bounds = match tokio::task::spawn_blocking(move || {
        crate::render::frame_bounds_from_scan(&decoded_scan, &site, product)
    })
    .await
    {
        Ok(Ok(bounds)) => bounds,
        _ => return None,
    };
    store_bounds(frame_cache, &scan.site, &scan.time, product, &bounds);
    Some(bounds)
}

// --- /api/frame.png --------------------------------------------------------

#[derive(Debug, Deserialize)]
struct FrameQuery {
    product: Option<String>,
    radar: Option<String>,
    time: Option<String>,
    size: Option<u32>,
    #[serde(default)]
    projection: FrameProjection,
}

/// Render-palette generation stamped into frame/tile cache keys. Bump
/// whenever `render::product_scale` changes: rendered PNGs are served
/// immutable for a year, so an unversioned key would keep serving
/// pre-palette-change pixels indefinitely.
pub const RENDER_VERSION: &str = "rain3";

/// Deterministic cache key for a rendered frame.
pub fn frame_cache_key(site: &str, time: &DateTime<Utc>, product: Product, size: u32) -> String {
    format!(
        "radard://frame?product={}&radar={site}&time={}&size={size}&render={RENDER_VERSION}",
        product.as_str(),
        time.to_rfc3339()
    )
}

fn frame_etag(key: &str) -> String {
    format!("\"{}\"", &DiskCache::key(key)[..16])
}

fn http_date(time: &DateTime<Utc>) -> String {
    time.format("%a, %d %b %Y %H:%M:%S GMT").to_string()
}

fn parse_time(s: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(s)
        .ok()
        .map(|dt| dt.with_timezone(&Utc))
        .or_else(|| {
            // Accept "2026-12-25T00:03:21Z" and the bucket's filename form
            // "20261225_000321" as conveniences.
            chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%dT%H:%M:%SZ")
                .ok()
                .map(|ndt| Utc.from_utc_datetime(&ndt))
                .or_else(|| {
                    chrono::NaiveDateTime::parse_from_str(s, "%Y%m%d_%H%M%S")
                        .ok()
                        .map(|ndt| Utc.from_utc_datetime(&ndt))
                })
        })
}

async fn frame_png(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    Query(q): Query<FrameQuery>,
) -> Response {
    let Some(product) = parse_product(q.product.as_deref()) else {
        return api_error(
            StatusCode::BAD_REQUEST,
            "only product=reflectivity or velocity is supported",
        );
    };
    let Some(radar) = q.radar.as_deref() else {
        return api_error(StatusCode::BAD_REQUEST, "radar query parameter is required");
    };
    let Some(time_raw) = q.time.as_deref() else {
        return api_error(StatusCode::BAD_REQUEST, "time query parameter is required");
    };
    let Some(time) = parse_time(time_raw) else {
        return api_error(
            StatusCode::BAD_REQUEST,
            "time must be RFC 3339, e.g. 2026-12-25T00:03:21Z",
        );
    };
    let site = match validate_site(radar) {
        Ok(s) => s,
        Err(e) => return api_error(StatusCode::BAD_REQUEST, &e.to_string()),
    };
    let size = q.size.unwrap_or(1024).clamp(256, 2048);

    let mut key = frame_cache_key(&site, &time, product, size);
    if q.projection == FrameProjection::Mercator {
        key.push_str("&projection=mercator");
    }
    let etag = frame_etag(&key);

    // Conditional requests: answer 304 without touching the cache or disk.
    if let Some(if_none_match) = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
    {
        if if_none_match.trim() == etag || if_none_match.contains(&etag) {
            return (StatusCode::NOT_MODIFIED, [(header::ETAG, etag)]).into_response();
        }
    }
    if let Some(if_modified_since) = headers
        .get(header::IF_MODIFIED_SINCE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| DateTime::parse_from_str(v, "%a, %d %b %Y %H:%M:%S GMT").ok())
        .map(|dt| dt.with_timezone(&Utc))
    {
        if if_modified_since >= time {
            return (StatusCode::NOT_MODIFIED, [(header::ETAG, etag)]).into_response();
        }
    }

    // A cold listing may only know the nominal range. Always send the
    // actual extent with the projected image, including on disk hits.
    let response = |png, bounds: Option<Bounds>| {
        let mut response = frame_response(png, &etag, &time);
        if q.projection == FrameProjection::Mercator {
            let bounds =
                bounds.or_else(|| cached_bounds(&state.frame_cache, &site, &time, product))?;
            let value = serde_json::to_string(&bounds).ok()?.parse().ok()?;
            response.headers_mut().insert("x-radar-bounds", value);
            response.headers_mut().insert(
                header::ACCESS_CONTROL_EXPOSE_HEADERS,
                header::HeaderValue::from_static("x-radar-bounds"),
            );
        }
        Some(response)
    };
    if let Ok(png) = state.frame_cache.read_body(&key) {
        if let Some(hit) = response(png, None) {
            return hit;
        }
    }

    // Render: find the exact volume for this time, fetch through the
    // cache, decode, render, store. Coalesced by cache key, so a
    // scrub drag that asks for the same frame several times renders
    // it once and every requester shares the bytes and exact bounds,
    // even if the best-effort cache writes fail.
    let site = site.clone();
    let fetcher = state.fetcher.clone();
    let decoded_cache = state.decoded.clone();
    let frame_cache = state.frame_cache.clone();
    let render_flights = state.renders.clone();
    let render_key = key.clone();
    let rendered = state
        .renders
        .coalesced_with_bounds(
            key,
            Box::pin(async move {
                let scans = list_scans(&fetcher, &site, time.date_naive())
                    .await
                    .map_err(|e| (StatusCode::BAD_GATEWAY, e.to_string()))?;
                let Some(scan) = scans.into_iter().find(|s| s.time == time) else {
                    return Err((StatusCode::NOT_FOUND, format!("no {site} volume at {time}")));
                };
                // Decode once per volume, shared with this frame's
                // tiles (the placeholder + tile path previously
                // decoded the volume twice). The render slot is only
                // taken for the render below, not the decode.
                let decoded = decoded_cache
                    .get(&fetcher, &scan)
                    .await
                    .map_err(|e| (StatusCode::BAD_GATEWAY, e.to_string()))?;
                let site_for_render = site.clone();
                let frame = {
                    let _render_permit = render_flights.acquire_render().await;
                    tokio::task::spawn_blocking(move || {
                        render_projected_frame(
                            &decoded,
                            &site_for_render,
                            product,
                            size,
                            q.projection,
                        )
                    })
                    .await
                    .map_err(|e| (StatusCode::BAD_GATEWAY, format!("render task failed: {e}")))?
                    .map_err(|e| (StatusCode::BAD_GATEWAY, e.to_string()))?
                };
                let _ = frame_cache.store(
                    &render_key,
                    &frame.png,
                    Some(&frame_etag(&render_key)),
                    Some(&http_date(&frame.time)),
                    Some("image/png"),
                );
                // The listing uses the volume start, not the selected
                // sweep's timestamp (which can differ, e.g. velocity).
                store_bounds(&frame_cache, &site, &time, product, &frame.bounds);
                Ok((frame.png, Some(frame.bounds)))
            }),
        )
        .await;
    match rendered {
        Ok((png, bounds)) => response(png, bounds).unwrap_or_else(|| {
            api_error(StatusCode::INTERNAL_SERVER_ERROR, "missing preview bounds")
        }),
        Err((status, message)) => api_error(status, &message),
    }
}

/// Deterministic cache key for a rendered tile.
pub fn tile_cache_key(
    site: &str,
    time: &DateTime<Utc>,
    product: Product,
    z: u32,
    x: u32,
    y: u32,
) -> String {
    format!(
        "radard://tile?product={}&radar={site}&time={}&z={z}&x={x}&y={y}&render={RENDER_VERSION}",
        product.as_str(),
        time.to_rfc3339()
    )
}

#[derive(Debug, Deserialize)]
struct TileQuery {
    time: Option<String>,
}

/// `GET /tiles/{product}/{radar}/{z}/{x}/{y}.png?time=…` — one
/// 256×256 slippy-map tile rendered natively from the volume's lowest
/// tilt for `product`. Tiles are immutable by (product, radar, time,
/// z, x, y) and disk-cached, like whole-frame PNGs.
async fn tile_png(
    State(state): State<Arc<AppState>>,
    headers: axum::http::HeaderMap,
    Query(q): Query<TileQuery>,
    axum::extract::Path((product_raw, radar, z, x, tail)): axum::extract::Path<(
        String,
        String,
        u32,
        u32,
        String,
    )>,
) -> Response {
    // axum 0.8 has no `{y}.png` suffix params, so the last segment
    // arrives as "{y}.png" through the wildcard and is parsed here.
    let Some(y_raw) = tail.strip_suffix(".png") else {
        return api_error(StatusCode::BAD_REQUEST, "tile URL must end in .png");
    };
    let Ok(y) = y_raw.parse::<u32>() else {
        return api_error(
            StatusCode::BAD_REQUEST,
            &format!("tile y coordinate is not a number: {y_raw}"),
        );
    };
    let Some(product) = parse_product(Some(product_raw.as_str())) else {
        return api_error(
            StatusCode::BAD_REQUEST,
            "only product=reflectivity or velocity is supported",
        );
    };
    let site = match validate_site(&radar) {
        Ok(s) => s,
        Err(e) => return api_error(StatusCode::BAD_REQUEST, &e.to_string()),
    };
    let Some(time_raw) = q.time.as_deref() else {
        return api_error(StatusCode::BAD_REQUEST, "time query parameter is required");
    };
    let Some(time) = parse_time(time_raw) else {
        return api_error(
            StatusCode::BAD_REQUEST,
            "time must be RFC 3339, e.g. 2026-12-25T00:03:21Z",
        );
    };
    if crate::render::tile_extent(z, x, y).is_none() {
        return api_error(
            StatusCode::BAD_REQUEST,
            &format!(
                "tile {z}/{x}/{y} out of range (z <= {})",
                crate::render::MAX_TILE_ZOOM
            ),
        );
    }

    let key = tile_cache_key(&site, &time, product, z, x, y);
    let etag = frame_etag(&key);
    if let Some(if_none_match) = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
    {
        if if_none_match.trim() == etag || if_none_match.contains(&etag) {
            return (StatusCode::NOT_MODIFIED, [(header::ETAG, etag)]).into_response();
        }
    }
    if let Some(meta) = state.frame_cache.meta(&key) {
        if let Ok(png) = state.frame_cache.read_body(&key) {
            let _ = meta;
            return frame_response(png, &etag, &time);
        }
    }

    // Tiles outside the volume's exact extent are transparent.
    // When the bounds warmer has already stored exact bounds for
    // this volume, serve the empty tile without listing, fetching
    // or decoding anything — MapLibre asks for the whole viewport,
    // most of which lies outside a ~5° sweep at zoom 6, and each
    // such tile previously paid a full decode + lowest-tilt pass
    // only to come back empty. Cached bounds are exact only (the
    // nominal fallback is never stored), so this cannot hide echo.
    if let (Some(bounds), Some(extent)) = (
        cached_bounds(&state.frame_cache, &site, &time, product),
        crate::render::tile_extent(z, x, y).map(Bounds::from),
    ) {
        if extent.east < bounds.west
            || extent.west > bounds.east
            || extent.north < bounds.south
            || extent.south > bounds.north
        {
            let png = crate::render::transparent_tile_png();
            let _ = state
                .frame_cache
                .store(&key, &png, None, None, Some("image/png"));
            return frame_response(png, &etag, &time);
        }
    }

    // Render: find the exact volume for this time, fetch through the
    // cache, decode, render, store. Coalesced by cache key, so the
    // prefetcher and MapLibre asking for the same tile at once
    // render it once and both get the bytes.
    let fetcher = state.fetcher.clone();
    let decoded_cache = state.decoded.clone();
    let frame_cache = state.frame_cache.clone();
    let render_flights = state.renders.clone();
    let render_key = key.clone();
    let rendered = state
        .renders
        .coalesced(
            key,
            Box::pin(async move {
                let scans = list_scans(&fetcher, &site, time.date_naive())
                    .await
                    .map_err(|e| (StatusCode::BAD_GATEWAY, e.to_string()))?;
                let Some(scan) = scans.into_iter().find(|s| s.time == time) else {
                    return Err((StatusCode::NOT_FOUND, format!("no {site} volume at {time}")));
                };
                // Decode once per volume (shared with the other
                // tiles of this frame); only the 256x256 render
                // below is per tile. The render slot is only taken
                // for that render, not the decode.
                let decoded = decoded_cache
                    .get(&fetcher, &scan)
                    .await
                    .map_err(|e| (StatusCode::BAD_GATEWAY, e.to_string()))?;
                let site = site.clone();
                let tile = {
                    let _render_permit = render_flights.acquire_render().await;
                    tokio::task::spawn_blocking(move || {
                        render_tile_from_scan(&decoded, &site, product, z, x, y)
                    })
                    .await
                    .map_err(|e| (StatusCode::BAD_GATEWAY, format!("render task failed: {e}")))?
                    .map_err(|e| (StatusCode::BAD_GATEWAY, e.to_string()))?
                };
                debug_assert_eq!((tile.width, tile.height), (TILE_SIZE, TILE_SIZE));
                let _ = frame_cache.store(
                    &render_key,
                    &tile.png,
                    Some(&frame_etag(&render_key)),
                    Some(&http_date(&tile.time)),
                    Some("image/png"),
                );
                // The tile's own extent is not the sweep's; only
                // warm the bounds cache from whole-frame renders.
                Ok(tile.png)
            }),
        )
        .await;
    match rendered {
        Ok(png) => frame_response(png, &etag, &time),
        Err((status, message)) => api_error(status, &message),
    }
}

fn frame_response(png: Vec<u8>, etag: &str, time: &DateTime<Utc>) -> Response {
    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "image/png".to_string()),
            (header::ETAG, etag.to_string()),
            (header::LAST_MODIFIED, http_date(time)),
            (
                header::CACHE_CONTROL,
                "public, max-age=31536000, immutable".to_string(),
            ),
        ],
        png,
    )
        .into_response()
}

fn api_error(status: StatusCode, message: &str) -> Response {
    let mut map = HashMap::new();
    map.insert("error".to_string(), message.to_string());
    (status, Json(serde_json::json!(map))).into_response()
}

/// Build the router with a [`Fetcher`] and a frame cache rooted beside the
/// raw-data cache.
pub fn app(fetcher: Fetcher, frame_cache: DiskCache) -> Router {
    router(AppState {
        fetcher,
        frame_cache,
        decoded: DecodeCache::new(),
        renders: RenderFlights::new(),
        warming: WarmJobs::default(),
    })
}

/// Serve `router` on `bind` until killed. Used by the `radard serve` CLI.
pub async fn serve(fetcher: Fetcher, frame_cache: DiskCache, bind: &str) -> anyhow::Result<()> {
    let listener = tokio::net::TcpListener::bind(bind)
        .await
        .with_context(|| format!("binding {bind}"))?;
    println!("radard listening on {}", listener.local_addr()?);
    axum::serve(listener, app(fetcher, frame_cache))
        .await
        .context("serving HTTP")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Timelike;

    #[test]
    fn preview_warmup_fills_the_gaps_between_the_first_five_scans() {
        // The API lists newest first. The slider counts from the oldest scan.
        let oldest_first: Vec<_> = preview_warm_indices(40).map(|i| 39 - i).collect();
        assert_eq!(oldest_first, [4, 14, 24, 34]);
        for n in 0..=40 {
            let indices: Vec<_> = preview_warm_indices(n).collect();
            assert!(indices.len() <= 4);
            assert!(indices.iter().all(|&i| i < n));
            assert!(indices.windows(2).all(|pair| pair[0] > pair[1]));
            if n < 9 {
                assert!(indices.is_empty());
            }
        }
    }

    #[test]
    fn window_scans_filters_sorts_dedupes_and_caps() {
        let at = |h: i64| {
            Utc.with_ymd_and_hms(2026, 12, 25, 0, 0, 0).unwrap() + chrono::Duration::hours(h)
        };
        let scan = |h: i64| ScanRef {
            key: format!("KDDC{h}"),
            site: "KDDC".into(),
            time: at(h),
            version: None,
            last_modified: None,
        };
        // Unsorted, with a duplicate and one outside each end.
        let scans = vec![scan(23), scan(1), scan(22), scan(23), scan(0), scan(24)];
        let got: Vec<_> = window_scans(scans, at(1), at(23), 2)
            .iter()
            .map(|s| s.time.hour())
            .collect();
        assert_eq!(got, vec![23, 22]);
        let all: Vec<_> = window_scans(vec![scan(2), scan(1)], at(1), at(3), 10)
            .iter()
            .map(|s| s.time.hour())
            .collect();
        assert_eq!(all, vec![2, 1]);
    }

    #[tokio::test]
    async fn mercator_waiters_get_fresh_bounds_when_the_cache_write_fails() {
        let root = std::env::temp_dir().join(format!("radard-bounds-{}", std::process::id()));
        std::fs::create_dir(&root).unwrap();
        let state = Arc::new(AppState {
            fetcher: Fetcher::new(DiskCache::at(root.join("raw")).unwrap()).unwrap(),
            frame_cache: DiskCache::at(root.join("frames")).unwrap(),
            decoded: DecodeCache::new(),
            renders: RenderFlights::new(),
            warming: WarmJobs::default(),
        });
        // A regular file blocks writes even when the test runs as root.
        std::fs::remove_dir_all(root.join("frames")).unwrap();
        std::fs::write(root.join("frames"), b"blocked").unwrap();
        let time = Utc.with_ymd_and_hms(2026, 12, 25, 0, 3, 21).unwrap();
        let product = Product::Reflectivity;
        let key = frame_cache_key("KDDC", &time, product, 512) + "&projection=mercator";
        let bounds = Bounds {
            west: -105.1,
            south: 33.6,
            east: -94.8,
            north: 41.9,
        };
        let expected = serde_json::to_string(&bounds).unwrap();
        let cache = state.frame_cache.clone();
        let leader = state.renders.coalesced_with_bounds(key, async move {
            store_bounds(&cache, "KDDC", &time, product, &bounds);
            Ok((b"preview".to_vec(), Some(bounds)))
        });
        let request = || {
            frame_png(
                State(Arc::clone(&state)),
                Default::default(),
                Query(FrameQuery {
                    radar: Some("KDDC".into()),
                    time: Some(time.to_rfc3339()),
                    product: None,
                    size: Some(512),
                    projection: FrameProjection::Mercator,
                }),
            )
        };
        // Register the offline producer before either handler can start a fetch.
        let (rendered, a, b) = tokio::join!(biased; leader, request(), request());
        assert!(cached_bounds(&state.frame_cache, "KDDC", &time, product).is_none());
        std::fs::remove_dir_all(root).unwrap();
        rendered.unwrap();
        for response in [a, b] {
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(response.headers()["x-radar-bounds"], expected.as_str());
            let body = axum::body::to_bytes(response.into_body(), 100)
                .await
                .unwrap();
            assert_eq!(body, "preview");
        }
    }

    #[tokio::test]
    async fn simultaneous_preview_requests_share_the_same_render_even_under_lock_contention() {
        let flights = RenderFlights::new();
        // Queue both readers before either can check for an existing render.
        // Unlocking between check and insertion would start two producers.
        let gate = flights.inner.inflight.lock().await;
        let produce = |byte: u8| {
            Box::pin(async move {
                tokio::task::yield_now().await;
                Ok(vec![byte])
            }) as RenderFuture
        };
        let mut first = std::pin::pin!(flights.coalesced("img".into(), produce(1)));
        let mut second = std::pin::pin!(flights.coalesced("img".into(), produce(2)));
        let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
        assert!(first.as_mut().poll(&mut cx).is_pending());
        assert!(second.as_mut().poll(&mut cx).is_pending());
        drop(gate);
        let (a, b) = tokio::join!(first, second);
        assert_eq!(a.unwrap(), b.unwrap());
    }

    #[tokio::test]
    async fn render_flights_coalesce_concurrent_requests_for_one_key() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let flights = RenderFlights::new();
        let calls = Arc::new(AtomicUsize::new(0));
        let make = |calls: Arc<AtomicUsize>| {
            Box::pin(async move {
                calls.fetch_add(1, Ordering::SeqCst);
                // Hold the flight open so the second caller joins it
                // instead of starting a second render.
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                Ok::<Vec<u8>, (StatusCode, String)>(b"png".to_vec())
            }) as RenderFuture
        };
        let (first, second) = tokio::join!(
            flights.coalesced("key".into(), make(Arc::clone(&calls))),
            flights.coalesced("key".into(), make(Arc::clone(&calls))),
        );
        assert_eq!(first.unwrap(), b"png");
        assert_eq!(second.unwrap(), b"png");
        assert_eq!(calls.load(Ordering::SeqCst), 1, "rendered once, shared");
        // A different key is independent.
        flights
            .coalesced("other".into(), make(Arc::clone(&calls)))
            .await
            .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn warm_jobs_dedupe_cancel_others_and_finish_by_flag() {
        let jobs = WarmJobs::default();
        let kddc = jobs.start("KDDC|reflectivity|24|512").unwrap();
        assert!(jobs.start("KDDC|reflectivity|24|512").is_none(), "duplicate warm joins the running one");
        let kdix = jobs.start("KDIX|reflectivity|24|512").unwrap();
        jobs.cancel_others("KDIX");
        assert!(kddc.load(Ordering::Relaxed), "other radar's warm is cancelled");
        assert!(!kdix.load(Ordering::Relaxed), "current radar's warm is untouched");
        jobs.finish("KDIX|reflectivity|24|512", &kddc);
        assert!(jobs.start("KDIX|reflectivity|24|512").is_none(), "stale finish must not forget the newer job");
        jobs.finish("KDIX|reflectivity|24|512", &kdix);
        assert!(jobs.start("KDIX|reflectivity|24|512").is_some(), "finished warm can be started again");
    }

    #[test]
    fn liveness_thresholds() {
        let now = Utc::now();
        let at = |mins: i64| now - chrono::Duration::minutes(mins);
        assert_eq!(liveness_status(Some(now), now), "online");
        assert_eq!(liveness_status(Some(at(15)), now), "online");
        assert_eq!(liveness_status(Some(at(16)), now), "stale");
        assert_eq!(liveness_status(Some(at(60)), now), "stale");
        assert_eq!(liveness_status(Some(at(61)), now), "offline");
        assert_eq!(liveness_status(None, now), "offline");
    }
}
