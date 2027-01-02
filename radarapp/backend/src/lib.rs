//! radard — radar backend library.
//!
//! Chunks so far:
//! * fetch + disk-cache of raw source data ("good-citizen caching").
//! * source adapters: NEXRAD Level II volumes from the public Unidata S3
//!   bucket, fetched through the cache.
//! * decode + render: lowest-tilt reflectivity → georeferenced PNG.
//! * axum HTTP service: `/api/radars`, `/api/frames`, `/api/frame.png`.
//!
//! MRMS (Track B) is deferred: its live source is GRIB2.gz, not GeoTIFF,
//! and the NOAA ImageServer rejects export requests (see docs/data-tracks.md).

pub mod api;
pub mod cache;
pub mod fetch;
pub mod render;
pub mod sources;
