//! radard — radar backend library.
//!
//! This chunk: fetch + disk-cache of raw source data ("good-citizen caching").
//! Later chunks add decode (nexrad / GeoTIFF), processing, rendering, and the
//! axum HTTP service described in docs/architecture.md.

pub mod cache;
pub mod fetch;
