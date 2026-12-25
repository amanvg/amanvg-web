//! Decode Level II volumes and render georeferenced product PNGs.
//!
//! Thin layer over the `nexrad` crate: bytes come from the cached
//! [`Fetcher`](crate::fetch::Fetcher) (never from `nexrad`'s own downloader,
//! which would bypass the good-citizen cache), get decoded with
//! `nexrad::load`, and the lowest tilt carrying the requested product
//! is drawn onto a latitude/longitude grid using the site's coordinate
//! system. The result carries the exact extent of the render, so a map
//! can place the PNG directly. Extents are per-product: velocity's max
//! range is often much shorter than reflectivity's.

use anyhow::{anyhow, Context, Result};
use chrono::{DateTime, Utc};
use nexrad::model::data::Product;
use nexrad::model::geo::{GeoExtent, RadarCoordinateSystem};
use nexrad::render::{default_scale, render_sweep, Color, RenderOptions};
use serde::{Deserialize, Serialize};

/// Geographic bounds of a rendered frame (degrees). `west`/`east` are
/// longitudes, `south`/`north` latitudes.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Bounds {
    pub west: f64,
    pub south: f64,
    pub east: f64,
    pub north: f64,
}

impl From<GeoExtent> for Bounds {
    fn from(e: GeoExtent) -> Self {
        Self {
            west: e.min.longitude,
            south: e.min.latitude,
            east: e.max.longitude,
            north: e.max.latitude,
        }
    }
}

/// A rendered, georeferenced frame ready to serve as `image/png`.
#[derive(Debug, Clone)]
pub struct Frame {
    pub png: Vec<u8>,
    /// Start time of the rendered sweep, UTC.
    pub time: DateTime<Utc>,
    pub bounds: Bounds,
    /// Elevation of the rendered tilt in degrees, if known.
    pub elevation_degrees: Option<f32>,
    pub width: u32,
    pub height: u32,
}

/// Decode `bytes` (one Level II volume) and render the lowest tilt's
/// reflectivity as a square PNG of `size` × `size` pixels.
///
/// Color uses the `nexrad` crate's default reflectivity scale; swapping in a
/// hand-rolled NWS palette is a localized change here (and in the
/// colorbar, once the frontend lands).
/// The lowest tilt carrying a product, plus everything needed to place
/// it on a map: its start time, the coordinate system that rendered it,
/// and the exact extent derived from the field's `max_range_km()`
/// (not a nominal coverage circle).
struct LowestField<'a> {
    sweep: &'a nexrad::model::data::Sweep,
    field: nexrad::model::data::SweepField,
    coord_system: RadarCoordinateSystem,
    extent: GeoExtent,
    time: DateTime<Utc>,
}

fn lowest_field<'a>(
    scan: &'a nexrad::model::data::Scan,
    site: &str,
    product: Product,
) -> Result<LowestField<'a>> {
    // Lowest tilt carrying the product: smallest elevation angle; fall
    // back to sweep order (first sweep is the lowest cut in practice).
    let mut best: Option<(&nexrad::model::data::Sweep, nexrad::model::data::SweepField)> = None;
    for sweep in scan.sweeps() {
        let Some(field) = sweep.field(product) else {
            continue;
        };
        let key = sweep
            .elevation_angle_degrees()
            .unwrap_or(f32::MAX)
            .total_cmp(&best.as_ref().map_or(f32::MIN, |(s, _)| {
                s.elevation_angle_degrees().unwrap_or(f32::MAX)
            }));
        // Keep the strictly-lower elevation; first seen wins ties.
        if best.is_none() || key == std::cmp::Ordering::Less {
            best = Some((sweep, field));
        }
    }
    let Some((sweep, field)) = best else {
        return Err(anyhow!("volume has no {product} sweep"));
    };
    let time = sweep
        .time_range()
        .map(|(start, _)| start)
        .or_else(|| scan.time_range().map(|(start, _)| start))
        .ok_or_else(|| anyhow!("volume carries no timestamps"))?;

    // Coordinate system: prefer the volume's own site block, else the
    // nexrad registry entry (feedhorn height then defaults to 0).
    let coord_system = match scan.site() {
        Some(site_meta) => RadarCoordinateSystem::new(site_meta),
        None => {
            let entry = nexrad::model::meta::registry::site_by_id(site)
                .ok_or_else(|| anyhow!("unknown radar site: {site}"))?;
            RadarCoordinateSystem::new(&entry.to_site().context("building site")?)
        }
    };
    let extent = coord_system.sweep_extent(field.max_range_km());
    Ok(LowestField {
        sweep,
        field,
        coord_system,
        extent,
        time,
    })
}

/// Decode `bytes` (one Level II volume) and render the lowest tilt's
/// `product` as a square PNG of `size` × `size` pixels.
///
/// Color uses the `nexrad` crate's default scale for the product;
/// swapping in a hand-rolled NWS palette is a localized change here
/// (and in the colorbar).
pub fn render_product(
    bytes: &[u8],
    site: &str,
    product: Product,
    size: u32,
) -> Result<Frame> {
    if size == 0 {
        return Err(anyhow!("render size must be > 0"));
    }
    let scan = nexrad::load(bytes.to_vec()).context("decoding Level II volume")?;
    let lowest = lowest_field(&scan, site, product)?;

    let options = RenderOptions::new(size, size)
        .with_background(Color::TRANSPARENT)
        .with_coord_system(lowest.coord_system)
        .with_extent(lowest.extent);
    let result =
        render_sweep(&lowest.field, &default_scale(product), &options).context("rendering sweep")?;

    let mut png = Vec::new();
    result.write_png(&mut png).context("encoding PNG")?;
    Ok(Frame {
        png,
        time: lowest.time,
        bounds: Bounds::from(lowest.extent),
        elevation_degrees: lowest.sweep.elevation_angle_degrees(),
        width: result.width(),
        height: result.height(),
    })
}

/// Render the lowest-tilt reflectivity PNG (see [`render_product`]).
pub fn render_reflectivity(bytes: &[u8], site: &str, size: u32) -> Result<Frame> {
    render_product(bytes, site, Product::Reflectivity, size)
}

/// Render the lowest-tilt radial velocity PNG (see [`render_product`]).
pub fn render_velocity(bytes: &[u8], site: &str, size: u32) -> Result<Frame> {
    render_product(bytes, site, Product::Velocity, size)
}

/// Exact bounds of the lowest tilt carrying `product` in `bytes`,
/// without rendering a PNG. Cheaper than [`render_product`] (decode
/// only), so listing endpoints can place frames precisely without
/// waiting for each frame to be rendered first.
pub fn frame_bounds(bytes: &[u8], site: &str, product: Product) -> Result<Bounds> {
    let scan = nexrad::load(bytes.to_vec()).context("decoding Level II volume")?;
    Ok(Bounds::from(lowest_field(&scan, site, product)?.extent))
}
