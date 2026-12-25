# Data tracks

**Track A — NEXRAD Level II (per-radar detail; the "real RadarScope" path)** ✅ *primary, shipped 2026-12-25*
- `nexrad` 1.0.0: decode Archive II volumes, render lowest-tilt reflectivity to PNG. We fetch through our own cache (`nexrad::load(bytes)`), not its downloader, and use its registry for site metadata / nearest-radar lookup.
- Source: `unidata-nexrad-level2.s3.amazonaws.com` — anonymous ListBucket **and** object GET both verified live (~4 MB volumes). The `noaa-nexrad-level2` bucket denies listing; `unidata-nexrad-level3` only carries 2020 sample files, so neither is used.
- Risk retired: crate is 1.0.0 and the API surface we need (`load`, `render_sweep`, geographic `RenderOptions`, registry) works end-to-end. Fallback (own decoder) not needed.

**Track B — MRMS composite (national view)** ⏸️ *deferred after spike, 2026-12-25*
- The live MRMS source is **GRIB2.gz** (`mrms.ncep.noaa.gov/2D/MergedReflectivityComposite/`, ~7 MB every ~2 min), not GeoTIFF. The NOAA ImageServer (`radar_base_reflectivity_time`) responds to metadata/query but **rejects all export formats** (400 "Output format not supported").
- Path forward if we want it: decode GRIB2 in Rust (e.g. `grib` crate, incl. Lambert projection + packing) — a dedicated spike, not a drop-in. Or re-examine WMS/tile services later.

The data spike picks the primary. The API is identical for both tracks: georeferenced frames + metadata.
