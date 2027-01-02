//! Offline tests for the axum API surface.
//!
//! Only paths that don't need upstream (registry listing, validation
//! errors, conditional-request short-circuit) run here; the live
//! list → fetch → render path is covered by `tests/live_nexrad.rs`.

use std::path::PathBuf;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use tower::ServiceExt;

use radard::api;
use radard::cache::DiskCache;
use radard::fetch::Fetcher;

fn test_app() -> (axum::Router, PathBuf) {
    static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = COUNTER.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let root = std::env::temp_dir().join(format!("radard-api-test-{}-{n}", std::process::id()));
    let fetcher = Fetcher::new(DiskCache::at(root.join("cache")).unwrap()).unwrap();
    let frame_cache = DiskCache::at(root.join("frames")).unwrap();
    (api::app(fetcher, frame_cache), root)
}

async fn get(app: &axum::Router, uri: &str) -> (StatusCode, axum::body::Bytes) {
    let resp = app
        .clone()
        .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
        .await
        .unwrap();
    let status = resp.status();
    let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
        .await
        .unwrap();
    (status, body)
}

#[tokio::test]
async fn healthz_ok() {
    let (app, _root) = test_app();
    let (status, body) = get(&app, "/healthz").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&body).unwrap()["status"],
        "ok"
    );
}

#[tokio::test]
async fn radars_lists_registry_sorted() {
    let (app, _root) = test_app();
    let (status, body) = get(&app, "/api/radars").await;
    assert_eq!(status, StatusCode::OK);
    let radars: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let arr = radars.as_array().unwrap();
    assert!(
        arr.len() > 100,
        "expected the full registry, got {}",
        arr.len()
    );
    assert_eq!(arr[0]["id"], "KABR");
    assert_eq!(arr[0]["name"], "Aberdeen, SD");
    assert!(arr
        .iter()
        .all(|r| r["lat"].is_number() && r["lon"].is_number()));
    let ids: Vec<&str> = arr.iter().map(|r| r["id"].as_str().unwrap()).collect();
    let mut sorted = ids.clone();
    sorted.sort();
    assert_eq!(ids, sorted);
}

#[tokio::test]
async fn radars_nearest_by_lat_lon() {
    let (app, _root) = test_app();
    // Downtown Oklahoma City → KTLX.
    let (status, body) = get(&app, "/api/radars?lat=35.4676&lon=-97.5164").await;
    assert_eq!(status, StatusCode::OK);
    let radars = serde_json::from_slice::<serde_json::Value>(&body).unwrap();
    assert_eq!(radars[0]["id"], "KTLX");
}

#[tokio::test]
async fn radars_rejects_partial_or_invalid_coords() {
    let (app, _root) = test_app();
    assert_eq!(
        get(&app, "/api/radars?lat=35.0").await.0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        get(&app, "/api/radars?lat=999&lon=0").await.0,
        StatusCode::BAD_REQUEST
    );
}

#[tokio::test]
async fn frames_validates_inputs_without_network() {
    let (app, _root) = test_app();
    assert_eq!(get(&app, "/api/frames").await.0, StatusCode::BAD_REQUEST);
    assert_eq!(
        get(&app, "/api/frames?radar=XXXX").await.0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        get(&app, "/api/frames?radar=KDDC&product=spectrum_width").await.0,
        StatusCode::BAD_REQUEST
    );
}

#[tokio::test]
async fn tiles_validate_inputs_without_network() {
    let (app, _root) = test_app();
    // Missing time.
    assert_eq!(get(&app, "/tiles/reflectivity/KDDC/6/14/24.png").await.0, StatusCode::BAD_REQUEST);
    // Unknown product / radar.
    assert_eq!(
        get(&app, "/tiles/spectrum_width/KDDC/6/14/24.png?time=2026-12-25T00:03:21Z").await.0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        get(&app, "/tiles/reflectivity/XXXX/6/14/24.png?time=2026-12-25T00:03:21Z").await.0,
        StatusCode::BAD_REQUEST
    );
    // Zoom too deep, x/y off the 2^z grid, non-.png tail.
    assert_eq!(
        get(&app, "/tiles/reflectivity/KDDC/20/14/24.png?time=2026-12-25T00:03:21Z").await.0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        get(&app, "/tiles/reflectivity/KDDC/2/4/0.png?time=2026-12-25T00:03:21Z").await.0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        get(&app, "/tiles/reflectivity/KDDC/6/14/24?time=2026-12-25T00:03:21Z").await.0,
        StatusCode::BAD_REQUEST
    );
    // Bad time.
    assert_eq!(
        get(&app, "/tiles/reflectivity/KDDC/6/14/24.png?time=nope").await.0,
        StatusCode::BAD_REQUEST
    );
}

#[tokio::test]
async fn map_preview_has_its_own_cache_entry_and_exact_bounds() {
    use chrono::{TimeZone, Utc};
    use nexrad::model::data::Product;
    use radard::render::Bounds;

    let (app, root) = test_app();
    let cache = DiskCache::at(root.join("frames")).unwrap();
    let time = Utc.with_ymd_and_hms(2026, 12, 25, 0, 3, 21).unwrap();
    let product = Product::Reflectivity;
    let key = api::frame_cache_key("KDDC", &time, product, 512);
    let projected = format!("{key}&projection=mercator");
    let bounds = Bounds {
        west: -105.1,
        south: 33.6,
        east: -94.8,
        north: 41.9,
    };
    cache.store(&key, b"geographic", None, None, None).unwrap();
    cache
        .store(&projected, b"map preview", None, None, None)
        .unwrap();
    cache
        .store(
            &api::frame_bounds_key("KDDC", &time, product),
            &serde_json::to_vec(&bounds).unwrap(),
            None,
            None,
            None,
        )
        .unwrap();

    let url = "/api/frame.png?radar=KDDC&time=2026-12-25T00:03:21Z&size=512";
    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("{url}&projection=mercator"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let (parts, body) = resp.into_parts();
    assert_eq!(
        axum::body::to_bytes(body, 100).await.unwrap(),
        "map preview"
    );
    assert_eq!(
        serde_json::from_slice::<Bounds>(parts.headers["x-radar-bounds"].as_bytes()).unwrap(),
        bounds
    );
    assert_eq!(get(&app, url).await.1, "geographic");
    assert_eq!(
        get(&app, &format!("{url}&projection=invalid")).await.0,
        StatusCode::BAD_REQUEST
    );
}

#[tokio::test]
async fn frame_png_validates_inputs_without_network() {
    let (app, _root) = test_app();
    assert_eq!(get(&app, "/api/frame.png").await.0, StatusCode::BAD_REQUEST);
    assert_eq!(
        get(&app, "/api/frame.png?radar=KDDC&time=not-a-time")
            .await
            .0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        get(
            &app,
            "/api/frame.png?radar=KDDC&time=2026-12-25T00:03:21Z&product=spectrum_width"
        )
        .await
        .0,
        StatusCode::BAD_REQUEST
    );
}
