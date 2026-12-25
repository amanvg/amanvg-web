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
use nexrad::model::geo::{GeoExtent, GeoPoint, RadarCoordinateSystem};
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

/// Tile edge length in pixels (XYZ slippy-map convention).
pub const TILE_SIZE: u32 = 256;
/// Deepest zoom served: finer than this, tiles are mostly empty
/// background and the render cost stops paying for itself.
pub const MAX_TILE_ZOOM: u32 = 19;

/// Geographic extent of slippy-map tile `{z}/{x}/{y}` in Web Mercator
/// (EPSG:3857) bounds, or `None` if `x`/`y` fall outside the `2^z`
/// grid. `y` grows southward, as in the XYZ scheme.
pub fn tile_extent(z: u32, x: u32, y: u32) -> Option<GeoExtent> {
    if z > MAX_TILE_ZOOM {
        return None;
    }
    let n = 1u32.checked_shl(z)? as f64;
    if x >= n as u32 || y >= n as u32 {
        return None;
    }
    let lon = |tx: f64| tx / n * 360.0 - 180.0;
    let lat = |ty: f64| {
        (f64::sinh(std::f64::consts::PI * (1.0 - 2.0 * ty / n))).atan().to_degrees()
    };
    Some(GeoExtent {
        min: GeoPoint {
            latitude: lat((y + 1) as f64),
            longitude: lon(x as f64),
        },
        max: GeoPoint {
            latitude: lat(y as f64),
            longitude: lon((x + 1) as f64),
        },
    })
}

fn transparent_tile_png() -> Vec<u8> {
    let mut png = Vec::new();
    let mut encoder = png::Encoder::new(&mut png, TILE_SIZE, TILE_SIZE);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    let mut writer = encoder.write_header().expect("PNG header");
    writer
        .write_image_data(&vec![0u8; (TILE_SIZE * TILE_SIZE * 4) as usize])
        .expect("PNG data");
    writer.finish().expect("PNG finish");
    png
}

/// Render slippy-map tile `{z}/{x}/{y}` for the lowest tilt carrying
/// `product`, directly from the sweep data (not cropped from a whole-
/// sweep PNG), so zoomed tiles stay at native resolution.
///
/// Tiles with no overlap with the sweep's extent return a fully
/// transparent PNG. `Frame.bounds` is the tile's own extent.
pub fn render_tile(
    bytes: &[u8],
    site: &str,
    product: Product,
    z: u32,
    x: u32,
    y: u32,
) -> Result<Frame> {
    let extent = tile_extent(z, x, y).ok_or_else(|| anyhow!("tile {z}/{x}/{y} out of range"))?;
    let scan = nexrad::load(bytes.to_vec()).context("decoding Level II volume")?;
    let lowest = lowest_field(&scan, site, product)?;
    let bounds = Bounds::from(extent);

    // No overlap with the sweep's coverage: nothing to draw.
    let overlaps = extent.min.longitude < lowest.extent.max.longitude
        && extent.max.longitude > lowest.extent.min.longitude
        && extent.min.latitude < lowest.extent.max.latitude
        && extent.max.latitude > lowest.extent.min.latitude;
    if !overlaps {
        return Ok(Frame {
            png: transparent_tile_png(),
            time: lowest.time,
            bounds,
            elevation_degrees: lowest.sweep.elevation_angle_degrees(),
            width: TILE_SIZE,
            height: TILE_SIZE,
        });
    }

    let options = RenderOptions::new(TILE_SIZE, TILE_SIZE)
        .with_background(Color::TRANSPARENT)
        .with_coord_system(lowest.coord_system)
        .with_extent(extent);
    let result =
        render_sweep(&lowest.field, &default_scale(product), &options).context("rendering tile")?;
    let mut png = Vec::new();
    result.write_png(&mut png).context("encoding PNG")?;
    Ok(Frame {
        png,
        time: lowest.time,
        bounds,
        elevation_degrees: lowest.sweep.elevation_angle_degrees(),
        width: result.width(),
        height: result.height(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tile_zero_covers_the_world() {
        let extent = tile_extent(0, 0, 0).unwrap();
        assert!((extent.min.longitude - (-180.0)).abs() < 1e-9);
        assert!((extent.max.longitude - 180.0).abs() < 1e-9);
        // Web Mercator cuts off at ~85.0511°.
        assert!((extent.max.latitude - 85.05112878).abs() < 1e-6);
        assert!((extent.min.latitude + 85.05112878).abs() < 1e-6);
    }

    #[test]
    fn tile_one_corners() {
        // NW quadrant: west of 0°, north of the equator.
        let nw = tile_extent(1, 0, 0).unwrap();
        assert!((nw.min.longitude + 180.0).abs() < 1e-9);
        assert!((nw.max.longitude).abs() < 1e-9);
        assert!((nw.min.latitude).abs() < 1e-9);
        assert!((nw.max.latitude - 85.05112878).abs() < 1e-6);
        // SE quadrant.
        let se = tile_extent(1, 1, 1).unwrap();
        assert!((se.min.longitude).abs() < 1e-9);
        assert!((se.max.longitude - 180.0).abs() < 1e-9);
        assert!((se.max.latitude).abs() < 1e-9);
    }

    #[test]
    fn tile_out_of_range_is_none() {
        assert!(tile_extent(MAX_TILE_ZOOM + 1, 0, 0).is_none());
        assert!(tile_extent(2, 4, 0).is_none());
        assert!(tile_extent(2, 0, 4).is_none());
        assert!(tile_extent(2, 3, 3).is_some());
    }
}
