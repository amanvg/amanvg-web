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
use nexrad::render::{
    default_scale, render_sweep, Color, ColorScale, ColorScaleLevel, DiscreteColorScale,
    Interpolation, RenderOptions,
};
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

/// Reflectivity palette (dBZ → hex): dark teal for light rain through
/// teal-green and green, yellow, orange and red to magenta and white
/// for extreme values. This is the single source of truth for
/// reflectivity color — `frontend/src/colorbar.ts` is regenerated
/// from [`reflectivity_scale`] and must stay in sync.
///
/// Thresholds are 5 dBZ steps; a value takes the color of the highest
/// level at or below it. Hex values are 8-digit `#RRGGBBAA` so the
/// frontend's hex strings match the rendered bytes exactly.
///
/// The low end is deliberately dark teal/grey-green, not the NWS
/// bright cyan/blue at 5–15 dBZ: over the dark basemap the blue
/// washed out and read as snow/ice instead of rain. The alpha ramp
/// keeps the shape of RadarScope's `BR.pal` (transparent below 5 dBZ,
/// full opacity at 20+), but with a higher floor (5 dBZ → 127,
/// 10 → 170, 15 → 217): the original 51/102 multiplied by the
/// layer's 0.85 `raster-opacity` left light rain almost invisible.
/// The ramp stays baked in (rather than decoupling it from the
/// opacity slider) so every consumer of the tiles sees the same
/// low-end visibility; the slider still scales the whole layer.
pub const REFLECTIVITY_PALETTE: &[(f32, &str)] = &[
    (0.0, "#00000000"),
    (5.0, "#357f727f"),
    (10.0, "#3fae86aa"),
    (15.0, "#62c153d9"),
    (20.0, "#00ff00ff"),
    (25.0, "#40ff40ff"),
    (30.0, "#00c800ff"),
    (35.0, "#ffff00ff"),
    (40.0, "#ffc040ff"),
    (45.0, "#ff8000ff"),
    (50.0, "#ff0000ff"),
    (55.0, "#ff0080ff"),
    (60.0, "#ff00ffff"),
    (65.0, "#c000ffff"),
    (70.0, "#ffffffff"),
    (75.0, "#ffffffff"),
];

fn hex_color(hex: &str) -> Color {
    debug_assert_eq!(hex.len(), 9);
    let byte = |i: usize| u8::from_str_radix(&hex[i..i + 2], 16).unwrap_or(0);
    Color::from_rgba8([byte(1), byte(3), byte(5), byte(7)])
}

/// The reflectivity scale from [`REFLECTIVITY_PALETTE`].
pub fn reflectivity_scale() -> DiscreteColorScale {
    DiscreteColorScale::new(
        REFLECTIVITY_PALETTE
            .iter()
            .map(|(value, hex)| ColorScaleLevel::new(*value, hex_color(hex)))
            .collect(),
    )
    .expect("REFLECTIVITY_PALETTE thresholds are finite and non-empty")
}

/// Render scale for `product`: [`REFLECTIVITY_PALETTE`] for
/// reflectivity, the `nexrad` crate's diverging scale for velocity
/// (and any other moment).
pub fn product_scale(product: Product) -> ColorScale {
    match product {
        Product::Reflectivity => reflectivity_scale().into(),
        _ => default_scale(product),
    }
}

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
        // Building a field copies every gate. Skip higher tilts and ties
        // before doing that work for every preview and every detail tile.
        if let Some((selected, _)) = &best {
            let angle = sweep.elevation_angle_degrees().unwrap_or(f32::MAX);
            let current = selected.elevation_angle_degrees().unwrap_or(f32::MAX);
            if !angle.total_cmp(&current).is_lt() {
                continue;
            }
        }
        if let Some(field) = sweep.field(product) {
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

/// Shared render options for whole frames and tiles: transparent
/// background and bilinear sampling. Bilinear blends gate *values*
/// before color mapping (falling back to nearest at non-valid gates),
/// so boundaries between 5 dBZ steps fade instead of stepping blockily
/// and MapLibre's own bilinear filtering no longer mixes hues.
fn sweep_options(
    size: u32,
    coord_system: RadarCoordinateSystem,
    extent: GeoExtent,
) -> RenderOptions {
    RenderOptions::new(size, size)
        .with_background(Color::TRANSPARENT)
        .with_coord_system(coord_system)
        .with_extent(extent)
        .with_interpolation(Interpolation::Bilinear)
}

/// Decode `bytes` (one Level II volume) and render the lowest tilt's
/// `product` as a square PNG of `size` × `size` pixels.
///
/// Color uses [`product_scale`]: [`REFLECTIVITY_PALETTE`] for reflectivity,
/// the crate's diverging scale for velocity.
pub fn render_product(bytes: &[u8], site: &str, product: Product, size: u32) -> Result<Frame> {
    if size == 0 {
        return Err(anyhow!("render size must be > 0"));
    }
    let scan = nexrad::load(bytes.to_vec()).context("decoding Level II volume")?;
    render_frame_from_scan(&scan, site, product, size)
}

/// [`render_product`] from an already-decoded scan, so a whole-frame
/// render (the frontend's placeholder) shares the decode with the
/// tiles of the same volume instead of decoding it a second time.
pub fn render_frame_from_scan(
    scan: &nexrad::model::data::Scan,
    site: &str,
    product: Product,
    size: u32,
) -> Result<Frame> {
    render_projected_frame(scan, site, product, size, FrameProjection::Geographic)
}

#[derive(Debug, Default, Copy, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum FrameProjection {
    #[default]
    Geographic,
    Mercator,
}

// MapLibre interpolates image rows in projected space. A linear latitude
// image would shift echoes when switching between the preview and tiles.
fn mercator_rows(north: f64, south: f64, size: usize) -> Vec<usize> {
    let top = north.to_radians().tan().asinh();
    let bottom = south.to_radians().tan().asinh();
    (0..size)
        .map(|row| {
            let y = top + (bottom - top) * (row as f64 + 0.5) / size as f64;
            let lat = y.sinh().atan().to_degrees();
            let src = (north - lat) / (north - south) * size as f64;
            (src as usize).min(size - 1)
        })
        .collect()
}

pub(crate) fn render_projected_frame(
    scan: &nexrad::model::data::Scan,
    site: &str,
    product: Product,
    size: u32,
    projection: FrameProjection,
) -> Result<Frame> {
    if size == 0 {
        return Err(anyhow!("render size must be > 0"));
    }
    let lowest = lowest_field(scan, site, product)?;

    let options = sweep_options(size, lowest.coord_system, lowest.extent);
    let result = render_sweep(&lowest.field, &product_scale(product), &options)
        .context("rendering sweep")?;

    let mut png = Vec::new();
    let bounds = Bounds::from(lowest.extent);
    if projection == FrameProjection::Mercator {
        // Copy whole rows so the palette and transparency stay intact.
        let stride = size as usize * 4;
        let mut rows = Vec::with_capacity(result.pixels().len());
        for y in mercator_rows(bounds.north, bounds.south, size as usize) {
            rows.extend_from_slice(&result.pixels()[y * stride..(y + 1) * stride]);
        }
        let mut encoder = png::Encoder::new(&mut png, size, size);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        let mut writer = encoder.write_header()?;
        writer.write_image_data(&rows)?;
        writer.finish()?;
    } else {
        result.write_png(&mut png).context("encoding PNG")?;
    }
    Ok(Frame {
        png,
        time: lowest.time,
        bounds,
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
/// Exact bounds of the lowest tilt carrying `product` in an
/// already-decoded `scan` (decode-only, no PNG). Callers that already
/// hold the decoded volume — e.g. the bounds warmer, sharing the
/// tile path's [`DecodeCache`](crate::api::DecodeCache) — use this
/// instead of decoding the volume a second time.
pub fn frame_bounds_from_scan(
    scan: &nexrad::model::data::Scan,
    site: &str,
    product: Product,
) -> Result<Bounds> {
    Ok(Bounds::from(lowest_field(scan, site, product)?.extent))
}

pub fn frame_bounds(bytes: &[u8], site: &str, product: Product) -> Result<Bounds> {
    let scan = nexrad::load(bytes.to_vec()).context("decoding Level II volume")?;
    frame_bounds_from_scan(&scan, site, product)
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
        (f64::sinh(std::f64::consts::PI * (1.0 - 2.0 * ty / n)))
            .atan()
            .to_degrees()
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

pub(crate) fn transparent_tile_png() -> Vec<u8> {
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

/// Decode one Level II volume. Callers serving many tiles for the same
/// volume should decode once and reuse the [`Scan`] via
/// [`render_tile_from_scan`] instead of decoding per tile.
pub fn load_scan(bytes: Vec<u8>) -> Result<nexrad::model::data::Scan> {
    nexrad::load(bytes).context("decoding Level II volume")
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
    render_tile_from_scan(&load_scan(bytes.to_vec())?, site, product, z, x, y)
}

/// [`render_tile`] from an already-decoded scan, so a burst of tile
/// requests for one volume decodes it once and only renders per tile.
pub fn render_tile_from_scan(
    scan: &nexrad::model::data::Scan,
    site: &str,
    product: Product,
    z: u32,
    x: u32,
    y: u32,
) -> Result<Frame> {
    let extent = tile_extent(z, x, y).ok_or_else(|| anyhow!("tile {z}/{x}/{y} out of range"))?;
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

    let options = sweep_options(TILE_SIZE, lowest.coord_system, extent);
    let result =
        render_sweep(&lowest.field, &product_scale(product), &options).context("rendering tile")?;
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
    fn map_preview_places_rows_at_mercator_latitudes() {
        // Halfway between 60°N and 30°N in Web Mercator is 47.06°N,
        // not 45°N. The source is sampled uniformly in latitude.
        let rows = mercator_rows(60.0, 30.0, 101);
        assert_eq!((rows[0], rows[50], rows[100]), (0, 43, 100));
        assert!(rows.windows(2).all(|w| w[0] <= w[1]));
        assert_eq!(mercator_rows(-30.0, -60.0, 101)[50], 57);
    }

    #[test]
    fn reflectivity_scale_matches_table() {
        let scale = reflectivity_scale();
        // Highest threshold at or below the value wins. Below 5 dBZ is
        // fully transparent; alpha ramps in through 15 dBZ, with a
        // floor high enough to stay visible under the layer opacity.
        assert_eq!(scale.color(-1.0).to_rgba8(), [0, 0, 0, 0]);
        assert_eq!(scale.color(4.9).to_rgba8(), [0, 0, 0, 0]);
        assert_eq!(scale.color(5.0).to_rgba8(), [0x35, 0x7f, 0x72, 127]);
        assert_eq!(scale.color(9.9).to_rgba8(), [0x35, 0x7f, 0x72, 127]);
        assert_eq!(scale.color(10.0).to_rgba8(), [0x3f, 0xae, 0x86, 170]);
        assert_eq!(scale.color(15.0).to_rgba8(), [0x62, 0xc1, 0x53, 217]);
        assert_eq!(scale.color(20.0).to_rgba8(), [0x00, 0xff, 0x00, 255]);
        assert_eq!(scale.color(32.0).to_rgba8(), [0x00, 0xc8, 0x00, 255]);
        assert_eq!(scale.color(52.0).to_rgba8(), [0xff, 0x00, 0x00, 255]);
        assert_eq!(scale.color(99.0).to_rgba8(), [0xff, 0xff, 0xff, 255]);
        assert_eq!(scale.levels().len(), REFLECTIVITY_PALETTE.len());
    }

    #[test]
    fn product_scale_uses_palette_only_for_reflectivity() {
        assert!(matches!(
            product_scale(Product::Reflectivity),
            ColorScale::Discrete(_)
        ));
        assert_eq!(
            product_scale(Product::Reflectivity).color(20.0).to_rgba8(),
            [0x00, 0xff, 0x00, 255]
        );
        // Velocity keeps the crate's diverging green/red scale.
        assert!(product_scale(Product::Velocity).color(-32.0).g > 0.7);
        assert!(product_scale(Product::Velocity).color(48.0).r > 0.7);
    }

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
