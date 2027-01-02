//! Integration tests for the good-citizen fetch + disk-cache chunk.
//!
//! A hand-rolled HTTP/1.1 test server (no extra deps) records requests so we
//! can assert on conditional-header behaviour and request counts.

#[path = "support/mod.rs"]
mod support;

use std::path::Path;
use std::time::Duration;

use radard::cache::{CacheHit, DiskCache};
use radard::fetch::{Fetcher, Source};
use support::{Reply, TempDir, TestServer};

fn cache_dir(tag: &str) -> TempDir {
    TempDir::new(tag)
}

fn fetcher(dir: &Path, client: Option<reqwest::Client>) -> Fetcher {
    let client = client.unwrap_or_else(|| {
        reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap()
    });
    Fetcher::with_client(client, DiskCache::at(dir.to_path_buf()).unwrap())
}

/// Rule: first fetch goes to the network, stores body + validators, and a
/// second fetch within the TTL is served from disk with zero requests.
#[tokio::test]
async fn fresh_entry_served_without_network() {
    let dir = cache_dir("fresh");
    let server = TestServer::start(vec![Reply::ok(b"radar-bytes")
        .with("ETag", "\"v1\"")
        .with("Last-Modified", "Wed, 24 Dec 2025 12:00:00 GMT")
        .with("Content-Type", "image/tiff")]);
    let url = format!("{}/mrms.tif", server.base);
    let ttl = Duration::from_secs(300);

    let f = fetcher(dir.path(), None);
    let first = f.get(&url, ttl).await.unwrap();
    assert_eq!(first.source, Source::Network);
    assert_eq!(first.bytes.to_vec(), b"radar-bytes");
    assert_eq!(server.request_count(), 1);
    assert!(server.recorded()[0].header("if-none-match").is_none());

    let second = f.get(&url, ttl).await.unwrap();
    assert_eq!(second.source, Source::CacheFresh);
    assert_eq!(second.bytes.to_vec(), b"radar-bytes");
    assert_eq!(
        server.request_count(),
        1,
        "fresh entry must not hit the network"
    );

    // Metadata round-tripped through the sidecar.
    let cache = DiskCache::at(dir.path().to_path_buf()).unwrap();
    match cache.lookup(&url, ttl).unwrap() {
        CacheHit::Fresh { meta, .. } => {
            assert_eq!(meta.etag.as_deref(), Some("\"v1\""));
            assert_eq!(
                meta.last_modified.as_deref(),
                Some("Wed, 24 Dec 2025 12:00:00 GMT")
            );
            assert_eq!(meta.content_type.as_deref(), Some("image/tiff"));
            assert_eq!(meta.size, 11);
        }
        other => panic!("expected Fresh, got {other:?}"),
    }
    assert_eq!(cache.read_body(&url).unwrap(), b"radar-bytes");
}

/// Rule: stale entry → conditional GET; 304 keeps the body and refreshes the
/// timestamp without transferring bytes.
#[tokio::test]
async fn stale_entry_revalidates_with_conditional_get() {
    let dir = cache_dir("revalidate");
    let server = TestServer::start(vec![
        Reply::ok(b"body-v1")
            .with("ETag", "\"v1\"")
            .with("Last-Modified", "Wed, 24 Dec 2025 12:00:00 GMT"),
        Reply::not_modified(),
    ]);
    let url = format!("{}/level2.bin", server.base);

    // TTL zero ⇒ the entry is stale immediately; get() revalidates.
    let f = fetcher(dir.path(), None);
    let first = f.get(&url, Duration::ZERO).await.unwrap();
    assert_eq!(first.source, Source::Network);

    let second = f.get(&url, Duration::ZERO).await.unwrap();
    assert_eq!(second.source, Source::Revalidated304);
    assert_eq!(second.bytes.to_vec(), b"body-v1");
    assert_eq!(server.request_count(), 2);

    let req = &server.recorded()[1];
    assert_eq!(req.header("if-none-match"), Some("\"v1\""));
    assert_eq!(
        req.header("if-modified-since"),
        Some("Wed, 24 Dec 2025 12:00:00 GMT")
    );
}

/// Rule: revalidation that yields 200 with new content updates the cache.
#[tokio::test]
async fn revalidation_with_new_content_updates_cache() {
    let dir = cache_dir("update");
    let server = TestServer::start(vec![
        Reply::ok(b"old").with("ETag", "\"v1\""),
        Reply::ok(b"new-content").with("ETag", "\"v2\""),
    ]);
    let url = format!("{}/data.bin", server.base);

    let f = fetcher(dir.path(), None);
    f.get(&url, Duration::ZERO).await.unwrap();
    let second = f.get(&url, Duration::ZERO).await.unwrap();
    assert_eq!(second.source, Source::Network);
    assert_eq!(second.bytes.to_vec(), b"new-content");
    assert_eq!(server.request_count(), 2);
    assert_eq!(server.recorded()[1].header("if-none-match"), Some("\"v1\""));

    let cache = DiskCache::at(dir.path().to_path_buf()).unwrap();
    assert_eq!(cache.read_body(&url).unwrap(), b"new-content");
    let meta = cache.meta(&url).expect("meta");
    assert_eq!(meta.etag.as_deref(), Some("\"v2\""));
}

/// Rule: upstream failure with a stale copy → serve stale, don't fail.
#[tokio::test]
async fn upstream_error_serves_stale_copy() {
    let dir = cache_dir("stale-on-error");
    let server = TestServer::start(vec![Reply::ok(b"cached-data")]);
    let url = format!("{}/feed.bin", server.base);

    let f = fetcher(dir.path(), None);
    f.get(&url, Duration::ZERO).await.unwrap();

    // Exhaust the server's replies: the next request gets no response and
    // the connection closes (simulating an outage).
    let second = f.get(&url, Duration::ZERO).await.unwrap();
    assert_eq!(second.source, Source::CacheStaleOnError);
    assert_eq!(second.bytes.to_vec(), b"cached-data");
}

/// Rule: failure with no cached copy → surface the error.
#[tokio::test]
async fn error_without_cache_is_an_error() {
    let dir = cache_dir("error-nocache");
    // Port 1 on localhost: nothing listens there; connect fails fast.
    let url = "http://127.0.0.1:1/missing.bin";
    let f = fetcher(dir.path(), None);
    let err = f.get(url, Duration::from_secs(300)).await.unwrap_err();
    let msg = format!("{err:#}");
    assert!(msg.contains("127.0.0.1"), "unexpected error: {msg}");
}

/// Cache-level sanity: touch() after a 304 makes the entry fresh again.
#[tokio::test]
async fn touch_makes_entry_fresh() {
    let dir = cache_dir("touch");
    let url = "https://example.com/x";
    let cache = DiskCache::at(dir.path().to_path_buf()).unwrap();
    cache.store(url, b"x", None, None, None).unwrap();
    std::thread::sleep(Duration::from_millis(1200));
    assert!(cache
        .lookup(url, Duration::from_secs(1))
        .unwrap()
        .is_stale());
    cache.touch(url).unwrap();
    assert!(cache
        .lookup(url, Duration::from_secs(1))
        .unwrap()
        .is_fresh());
}

/// Two different URLs never collide, and entries coexist.
#[tokio::test]
async fn entries_are_keyed_by_url() {
    let dir = cache_dir("keys");
    let server = TestServer::start(vec![Reply::ok(b"aaa"), Reply::ok(b"bbb-distinct")]);
    let url_a = format!("{}/a", server.base);
    let url_b = format!("{}/b", server.base);
    let ttl = Duration::from_secs(300);

    let f = fetcher(dir.path(), None);
    f.get(&url_a, ttl).await.unwrap();
    f.get(&url_b, ttl).await.unwrap();

    let cache = DiskCache::at(dir.path().to_path_buf()).unwrap();
    assert_eq!(cache.read_body(&url_a).unwrap(), b"aaa");
    assert_eq!(cache.read_body(&url_b).unwrap(), b"bbb-distinct");
    assert_eq!(cache.meta(&url_a).unwrap().size, 3);
    assert_eq!(cache.meta(&url_b).unwrap().size, 12);
}

/// Single-flight: concurrent `get()` calls for the same URL coalesce into
/// one upstream request; all callers share the leader's body.
/// Cancelling the leader (what a client timeout/abort does to the
/// axum handler) must not poison the URL: the detached leader still
/// completes, waiters share its result, and a later `get()` succeeds
/// instead of hanging on an orphaned flight. Regression test for the
/// KDIX `loading … timed out` hang.
#[tokio::test]
async fn cancelled_leader_does_not_poison_url() {
    let dir = cache_dir("cancelled-leader");
    let server = TestServer::start(vec![
        Reply::ok(b"survived").delayed(Duration::from_millis(400)),
    ]);
    let url = format!("{}/slow.bin", server.base);
    let f = fetcher(dir.path(), None);

    // Start the leader, then drop its future before the reply lands.
    let leader_f = f.clone();
    let leader_url = url.clone();
    let mut leader = Box::pin(leader_f.get(&leader_url, Duration::ZERO));
    tokio::time::timeout(Duration::from_millis(50), &mut leader)
        .await
        .expect_err("leader should still be in flight");
    drop(leader); // cancellation: old code orphaned the flight here

    let got = tokio::time::timeout(Duration::from_secs(3), f.get(&url, Duration::ZERO))
        .await
        .expect("second get must not hang on the cancelled leader")
        .unwrap();
    assert_eq!(got.bytes.to_vec(), b"survived");
    assert_eq!(server.request_count(), 1, "the detached leader fetched once");

    // And a fresh call after completion works too.
    let again = f.get(&url, Duration::ZERO).await.unwrap();
    assert_eq!(again.bytes.to_vec(), b"survived");
}

#[tokio::test]
async fn concurrent_gets_coalesce_into_one_request() {
    let dir = cache_dir("single-flight");
    let server = TestServer::start(vec![
        Reply::ok(b"shared-volume").delayed(Duration::from_millis(300))
    ]);
    let url = format!("{}/volume.bin", server.base);
    let f = fetcher(dir.path(), None);

    let mut handles = Vec::new();
    for _ in 0..8 {
        let f = f.clone();
        let url = url.clone();
        handles.push(tokio::spawn(
            async move { f.get(&url, Duration::ZERO).await },
        ));
    }
    for handle in handles {
        let fetched = handle.await.unwrap().unwrap();
        assert_eq!(fetched.bytes.to_vec(), b"shared-volume");
    }
    assert_eq!(server.request_count(), 1, "concurrent gets must coalesce");
}
