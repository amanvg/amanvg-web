//! Live end-to-end test against the public Unidata Level II bucket:
//! list → fetch (through the cache) → decode → render a real frame.
//!
//! Ignored by default (needs network, ~5 MB download). Run with:
//! `cargo test --test live_nexrad -- --ignored`

use std::path::PathBuf;

use radard::api;
use radard::cache::DiskCache;
use radard::fetch::Fetcher;
use radard::render::{frame_bounds, render_product, render_reflectivity, render_velocity};
use radard::sources::{fetch_scan, latest_scan, list_scans};

fn live_cache(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("radard-live-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    dir
}

#[tokio::test]
#[ignore = "live network test: cargo test --test live_nexrad -- --ignored"]
async fn live_list_fetch_render_kddc() {
    let root = live_cache("render");
    let fetcher = Fetcher::new(DiskCache::at(root.join("cache")).unwrap()).unwrap();

    let scans = list_scans(&fetcher, "KDDC", chrono::Utc::now().date_naive())
        .await
        .unwrap();
    assert!(!scans.is_empty(), "expected KDDC volumes today");

    let latest = latest_scan(&fetcher, "KDDC").await.unwrap();
    let fetched = fetch_scan(&fetcher, &latest).await.unwrap();
    assert!(fetched.bytes.len() > 100_000, "volume looks truncated");

    let frame = render_reflectivity(&fetched.bytes, "KDDC", 512).unwrap();
    // Decode-only bounds must agree exactly with the rendered frame's.
    assert_eq!(
        frame_bounds(&fetched.bytes, "KDDC", nexrad::model::data::Product::Reflectivity).unwrap(),
        frame.bounds
    );

    // Velocity: lowest-tilt render + decode-only bounds agree, and its
    // extent is its own (velocity max range is often shorter).
    let velocity = render_velocity(&fetched.bytes, "KDDC", 512).unwrap();
    assert!(velocity.png.starts_with(b"\x89PNG"), "not a PNG");
    assert_eq!((velocity.width, velocity.height), (512, 512));
    assert_eq!(
        frame_bounds(&fetched.bytes, "KDDC", nexrad::model::data::Product::Velocity).unwrap(),
        velocity.bounds
    );
    assert_eq!(
        render_product(&fetched.bytes, "KDDC", nexrad::model::data::Product::Velocity, 512)
            .unwrap()
            .bounds,
        velocity.bounds
    );
    assert!(frame.png.starts_with(b"\x89PNG"), "not a PNG");
    assert_eq!((frame.width, frame.height), (512, 512));
    // KDDC (Dodge City, KS, ~37.76, -100.01) must fall inside the extent.
    assert!(frame.bounds.west < -100.0 && frame.bounds.east > -100.0);
    assert!(frame.bounds.south < 37.76 && frame.bounds.north > 37.76);
    assert!(frame.elevation_degrees.is_some_and(|e| e < 1.0));

    // Second fetch of the same volume must come from the cache.
    let again = fetch_scan(&fetcher, &latest).await.unwrap();
    assert_eq!(again.source, radard::fetch::Source::CacheFresh);
}

#[tokio::test]
#[ignore = "live network test: cargo test --test live_nexrad -- --ignored"]
async fn live_api_tiles() {
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use tower::ServiceExt;

    let root = live_cache("tiles");
    let fetcher = Fetcher::new(DiskCache::at(root.join("cache")).unwrap()).unwrap();
    let app = api::app(fetcher, DiskCache::at(root.join("frames")).unwrap());

    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/frames?radar=KDDC&limit=1")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let frames: serde_json::Value =
        serde_json::from_slice(&axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap())
            .unwrap();
    let time = frames[0]["time"].as_str().unwrap().to_string();

    // Tile containing KDDC (~37.76, -100.01) at z=6: x=14, y=24.
    for product in ["reflectivity", "velocity"] {
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/tiles/{product}/KDDC/6/14/24.png?time={time}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK, "{product} tile");
        assert_eq!(resp.headers()["content-type"], "image/png");
        let png = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        assert!(png.starts_with(b"\x89PNG"), "{product} tile not a PNG");
        // 256x256 header check.
        assert_eq!(
            (u32::from_be_bytes(png[16..20].try_into().unwrap()), u32::from_be_bytes(png[20..24].try_into().unwrap())),
            (256, 256),
            "{product} tile dimensions"
        );
    }

    // A tile far outside coverage (NW quadrant at z=1) is a transparent
    // PNG, not an error.
    let resp = app
        .oneshot(
            Request::builder()
                .uri(format!("/tiles/reflectivity/KDDC/1/0/0.png?time={time}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let png = axum::body::to_bytes(resp.into_body(), usize::MAX).await.unwrap();
    assert!(png.starts_with(b"\x89PNG"));
}

#[tokio::test]
#[ignore = "live network test: cargo test --test live_nexrad -- --ignored"]
async fn live_api_frames_then_frame_png() {
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use tower::ServiceExt;

    let root = live_cache("api");
    let fetcher = Fetcher::new(DiskCache::at(root.join("cache")).unwrap()).unwrap();
    let app = api::app(fetcher, DiskCache::at(root.join("frames")).unwrap());

    let resp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/frames?radar=KDDC&limit=3")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
        .await
        .unwrap();
    let frames: serde_json::Value = serde_json::from_slice(&body).unwrap();
    let first = &frames[0];
    assert_eq!(first["radar"], "KDDC");
    let time = first["time"].as_str().unwrap().to_string();
    let url = first["url"].as_str().unwrap().to_string();
    assert!(url.contains(&time));

    let resp = app
        .oneshot(Request::builder().uri(&url).body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        resp.headers()["content-type"],
        "image/png",
        "frame.png must be a PNG"
    );
    let png = axum::body::to_bytes(resp.into_body(), usize::MAX)
        .await
        .unwrap();
    assert!(png.starts_with(b"\x89PNG"));
}
