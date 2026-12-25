# Data tracks

**Track A — NEXRAD Level II (per-radar detail; the "real RadarScope" path)**
- `nexrad` Rust crate: download Archive II volumes from NOAA AWS, decode RDA/RPG messages, composite reflectivity, render RGBA/PNG. Handles legacy formats back to 1991.
- We own polar→map reprojection + colorization (full control; the same machinery later serves velocity, dual-pol, cross-sections).
- Risks: bucket object-level access unverified (listing denied); crate is young (v1.0.0, single maintainer). Fallback: write our own Archive II decoder (format is publicly documented in NOAA ICDs) or ship Track B only.

**Track B — MRMS composite (national view; fastest to pixels)**
- MRMS reflectivity GeoTIFFs via NOAA Open Data / `mapservices.weather.noaa.gov` ImageServer REST export.
- Already in a map projection → colorize → PNG/tiles; **no polar reprojection needed**.
- Risks: exact bucket/endpoint layout to confirm in the spike; GeoTIFF decoding in Rust (`geotiff` crate) or use ImageServer's rendered exports directly.

The data spike picks the primary. The API is identical for both tracks: georeferenced frames + metadata.
