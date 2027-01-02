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

/// RadarScope Standard (Low-Filter) reflectivity palette (dBZ → hex).
///
/// This mirrors the bundled `DR-LowFilter.pal` resource: 254 color entries
/// at 0.5 dBZ intervals from -32 through 94.5 dBZ. Each value takes the
/// color of the highest level at or below it. Hex values are 8-digit
/// `#RRGGBBAA` so the frontend's hex strings match the rendered bytes exactly.
///
/// The underlying low-filter ramp reaches full opacity at 18 dBZ. For
/// reflectivity readings below 20 dBZ, the palette alpha is halved (rounded
/// down to an 8-bit value); readings at 20 dBZ and above are unchanged.
pub const REFLECTIVITY_PALETTE: &[(f32, &str)] = &[
    (-32.0, "#00000000"),
    (-31.5, "#00000000"),
    (-31.0, "#00000000"),
    (-30.5, "#00000000"),
    (-30.0, "#00000000"),
    (-29.5, "#00000000"),
    (-29.0, "#00000000"),
    (-28.5, "#00000000"),
    (-28.0, "#00000000"),
    (-27.5, "#00000000"),
    (-27.0, "#00000000"),
    (-26.5, "#00000000"),
    (-26.0, "#00000000"),
    (-25.5, "#00000000"),
    (-25.0, "#00000000"),
    (-24.5, "#00000000"),
    (-24.0, "#00000000"),
    (-23.5, "#00000000"),
    (-23.0, "#00000000"),
    (-22.5, "#00000000"),
    (-22.0, "#00000000"),
    (-21.5, "#00000000"),
    (-21.0, "#00000000"),
    (-20.5, "#00000000"),
    (-20.0, "#00000000"),
    (-19.5, "#00000000"),
    (-19.0, "#00000000"),
    (-18.5, "#00000000"),
    (-18.0, "#00000000"),
    (-17.5, "#00000000"),
    (-17.0, "#00000000"),
    (-16.5, "#00000000"),
    (-16.0, "#00000000"),
    (-15.5, "#00000000"),
    (-15.0, "#00000000"),
    (-14.5, "#00000000"),
    (-14.0, "#00000000"),
    (-13.5, "#00000000"),
    (-13.0, "#00000000"),
    (-12.5, "#00000000"),
    (-12.0, "#00000000"),
    (-11.5, "#00000000"),
    (-11.0, "#00000000"),
    (-10.5, "#00000000"),
    (-10.0, "#00000000"),
    (-9.5, "#00000000"),
    (-9.0, "#00000000"),
    (-8.5, "#00000000"),
    (-8.0, "#00000000"),
    (-7.5, "#00000000"),
    (-7.0, "#00000000"),
    (-6.5, "#00000000"),
    (-6.0, "#00000000"),
    (-5.5, "#00000000"),
    (-5.0, "#00000000"),
    (-4.5, "#00000000"),
    (-4.0, "#00000000"),
    (-3.5, "#00000000"),
    (-3.0, "#00000000"),
    (-2.5, "#00000000"),
    (-2.0, "#00000000"),
    (-1.5, "#00000000"),
    (-1.0, "#00000000"),
    (-0.5, "#00000000"),
    (0.0, "#8b939200"),
    (0.5, "#87909103"),
    (1.0, "#828c9007"),
    (1.5, "#7d888f0a"),
    (2.0, "#78848e0e"),
    (2.5, "#73808e11"),
    (3.0, "#6f7c8d15"),
    (3.5, "#6a788c18"),
    (4.0, "#65748b1c"),
    (4.5, "#60708a1f"),
    (5.0, "#5c6d8923"),
    (5.5, "#57698826"),
    (6.0, "#5265872a"),
    (6.5, "#4d61862e"),
    (7.0, "#495d8531"),
    (7.5, "#44598435"),
    (8.0, "#3f558338"),
    (8.5, "#3a51823c"),
    (9.0, "#364e823f"),
    (9.5, "#37518443"),
    (10.0, "#39558646"),
    (10.5, "#3b59884a"),
    (11.0, "#3d5d8a4d"),
    (11.5, "#3f618d51"),
    (12.0, "#41658f55"),
    (12.5, "#43699158"),
    (13.0, "#456d935c"),
    (13.5, "#4771955f"),
    (14.0, "#49759863"),
    (14.5, "#4a799a66"),
    (15.0, "#4c7d9c6a"),
    (15.5, "#4e819e6d"),
    (16.0, "#5085a071"),
    (16.5, "#5289a374"),
    (17.0, "#548da578"),
    (17.5, "#5691a77b"),
    (18.0, "#5895a97f"),
    (18.5, "#5a99ab7f"),
    (19.0, "#5c9dae7f"),
    (19.5, "#4ca58e7f"),
    (20.0, "#3cad6eff"),
    (20.5, "#2db64eff"),
    (21.0, "#2aaf48ff"),
    (21.5, "#27a943ff"),
    (22.0, "#25a33eff"),
    (22.5, "#229c38ff"),
    (23.0, "#1f9633ff"),
    (23.5, "#1d902eff"),
    (24.0, "#1a8928ff"),
    (24.5, "#188323ff"),
    (25.0, "#157d1eff"),
    (25.5, "#127618ff"),
    (26.0, "#107013ff"),
    (26.5, "#0d6a0eff"),
    (27.0, "#0b6409ff"),
    (27.5, "#237308ff"),
    (28.0, "#3b8207ff"),
    (28.5, "#539106ff"),
    (29.0, "#6ba105ff"),
    (29.5, "#83b004ff"),
    (30.0, "#9bbf03ff"),
    (30.5, "#b3cf02ff"),
    (31.0, "#cbde01ff"),
    (31.5, "#e3ed00ff"),
    (32.0, "#fcfd00ff"),
    (32.5, "#f8f800ff"),
    (33.0, "#f4f300ff"),
    (33.5, "#f1ee00ff"),
    (34.0, "#ede900ff"),
    (34.5, "#e9e400ff"),
    (35.0, "#e6df00ff"),
    (35.5, "#e2da00ff"),
    (36.0, "#ded500ff"),
    (36.5, "#dbd000ff"),
    (37.0, "#d7cb00ff"),
    (37.5, "#d3c600ff"),
    (38.0, "#d0c100ff"),
    (38.5, "#ccbc00ff"),
    (39.0, "#c8b700ff"),
    (39.5, "#c5b300ff"),
    (40.0, "#fa9400ff"),
    (40.5, "#f69000ff"),
    (41.0, "#f28d01ff"),
    (41.5, "#ee8a01ff"),
    (42.0, "#ea8702ff"),
    (42.5, "#e78403ff"),
    (43.0, "#e38103ff"),
    (43.5, "#df7e04ff"),
    (44.0, "#db7b05ff"),
    (44.5, "#d77805ff"),
    (45.0, "#d47406ff"),
    (45.5, "#d07106ff"),
    (46.0, "#cc6e07ff"),
    (46.5, "#c86b08ff"),
    (47.0, "#c46808ff"),
    (47.5, "#c16509ff"),
    (48.0, "#bd620aff"),
    (48.5, "#b95f0aff"),
    (49.0, "#b55c0bff"),
    (49.5, "#b2590cff"),
    (50.0, "#f9230bff"),
    (50.5, "#f2230cff"),
    (51.0, "#ec230dff"),
    (51.5, "#e6230eff"),
    (52.0, "#df240fff"),
    (52.5, "#d92410ff"),
    (53.0, "#d32411ff"),
    (53.5, "#cd2412ff"),
    (54.0, "#c62513ff"),
    (54.5, "#c02514ff"),
    (55.0, "#ba2516ff"),
    (55.5, "#b42517ff"),
    (56.0, "#ad2618ff"),
    (56.5, "#a72619ff"),
    (57.0, "#a1261aff"),
    (57.5, "#9b261bff"),
    (58.0, "#94271cff"),
    (58.5, "#8e271dff"),
    (59.0, "#88271eff"),
    (59.5, "#822820ff"),
    (60.0, "#ca99b4ff"),
    (60.5, "#c992b0ff"),
    (61.0, "#c98badff"),
    (61.5, "#c885a9ff"),
    (62.0, "#c87ea6ff"),
    (62.5, "#c778a2ff"),
    (63.0, "#c7719fff"),
    (63.5, "#c76a9bff"),
    (64.0, "#c66498ff"),
    (64.5, "#c65d94ff"),
    (65.0, "#c55791ff"),
    (65.5, "#c5508dff"),
    (66.0, "#c44a8aff"),
    (66.5, "#c44386ff"),
    (67.0, "#c43c83ff"),
    (67.5, "#c3367fff"),
    (68.0, "#c32f7cff"),
    (68.5, "#c22978ff"),
    (69.0, "#c22275ff"),
    (69.5, "#c21c72ff"),
    (70.0, "#9a24e0ff"),
    (70.5, "#9522dbff"),
    (71.0, "#9021d7ff"),
    (71.5, "#8b20d2ff"),
    (72.0, "#861fceff"),
    (72.5, "#811ec9ff"),
    (73.0, "#7c1dc5ff"),
    (73.5, "#781cc1ff"),
    (74.0, "#731bbcff"),
    (74.5, "#6e1ab8ff"),
    (75.0, "#6918b3ff"),
    (75.5, "#6417afff"),
    (76.0, "#5f16aaff"),
    (76.5, "#5b15a6ff"),
    (77.0, "#5614a2ff"),
    (77.5, "#51139dff"),
    (78.0, "#4c1299ff"),
    (78.5, "#471194ff"),
    (79.0, "#421090ff"),
    (79.5, "#3e0f8cff"),
    (80.0, "#84fdffff"),
    (80.5, "#80f5f9ff"),
    (81.0, "#7deef3ff"),
    (81.5, "#79e7edff"),
    (82.0, "#76e0e7ff"),
    (82.5, "#73d9e1ff"),
    (83.0, "#6fd2dbff"),
    (83.5, "#6ccbd5ff"),
    (84.0, "#69c4cfff"),
    (84.5, "#65bdc9ff"),
    (85.0, "#62b5c4ff"),
    (85.5, "#5eaebeff"),
    (86.0, "#5ba7b8ff"),
    (86.5, "#58a0b2ff"),
    (87.0, "#5499acff"),
    (87.5, "#5192a6ff"),
    (88.0, "#4e8ba0ff"),
    (88.5, "#4a849aff"),
    (89.0, "#477d94ff"),
    (89.5, "#44768fff"),
    (90.0, "#a16549ff"),
    (90.5, "#9b5a41ff"),
    (91.0, "#965038ff"),
    (91.5, "#914630ff"),
    (92.0, "#8c3c28ff"),
    (92.5, "#873220ff"),
    (93.0, "#822818ff"),
    (93.5, "#7d1e10ff"),
    (94.0, "#781408ff"),
    (94.5, "#730a01ff"),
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
/// so boundaries between 0.5 dBZ steps fade instead of stepping blockily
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
        // RadarScope's Low-Filter table has 254 entries at 0.5 dBZ intervals.
        assert_eq!(REFLECTIVITY_PALETTE.len(), 254);
        assert!(REFLECTIVITY_PALETTE
            .windows(2)
            .all(|pair| { (pair[1].0 - pair[0].0 - 0.5).abs() < 1e-6 }));
        // Highest threshold at or below the value wins.
        assert_eq!(scale.color(-33.0).to_rgba8(), [0, 0, 0, 0]);
        assert_eq!(scale.color(0.0).to_rgba8(), [0x8b, 0x93, 0x92, 0]);
        assert_eq!(scale.color(0.5).to_rgba8(), [0x87, 0x90, 0x91, 3]);
        assert_eq!(scale.color(4.9).to_rgba8(), [0x60, 0x70, 0x8a, 31]);
        assert_eq!(scale.color(5.0).to_rgba8(), [0x5c, 0x6d, 0x89, 35]);
        assert_eq!(scale.color(17.9).to_rgba8(), [0x56, 0x91, 0xa7, 123]);
        assert_eq!(scale.color(18.0).to_rgba8(), [0x58, 0x95, 0xa9, 127]);
        assert_eq!(scale.color(19.5).to_rgba8(), [0x4c, 0xa5, 0x8e, 127]);
        assert_eq!(scale.color(20.0).to_rgba8(), [0x3c, 0xad, 0x6e, 255]);
        assert_eq!(scale.color(32.0).to_rgba8(), [0xfc, 0xfd, 0x00, 255]);
        assert_eq!(scale.color(50.0).to_rgba8(), [0xf9, 0x23, 0x0b, 255]);
        assert_eq!(scale.color(94.5).to_rgba8(), [0x73, 0x0a, 0x01, 255]);
        assert_eq!(scale.color(99.0).to_rgba8(), [0x73, 0x0a, 0x01, 255]);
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
            [0x3c, 0xad, 0x6e, 255]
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
