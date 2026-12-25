# What we learned from RadarScope (REA investigation, 2026-12-25)

Evidence: `/Applications/RadarScope.app` v5.8 (com.basevelocity.RadarScope), binary symbols, bundled help docs. Checkpoint: `/tmp/radarscope-rea-evidence`.

- **Platform:** Mac Catalyst (shared iOS codebase; iOS/macOS/tvOS/Watch). Swift, UIKit+SwiftUI, The Composable Architecture, pointfreeco libs, SwiftProtobuf, AWS SDK for Swift + Amplify/Cognito.
- **Rendering:** custom Metal engine in an 82 MB `RadarScopeCoreMetal.framework` — scene graph (`MapScene`), vertical cross-sections (`CrossSectionSceneController`, 290 symbols), 3D camera, raster tile textures, vector drawing, spring animations, user-definable color palettes.
- **Data feeds:**
  - Primary: their own servers — `level3.allisonhouse.com` (NEXRAD **Level III** products + "super-res"), `rs.allisonhouse.com` (METARs, warnings), `sse.allisonhouse.com` (server-sent-events push = paid "faster updates")
  - Fallback providers they expose to users: **public Unidata Level III S3 bucket** (`unidata-nexrad-level3.s3.amazonaws.com`), DTN WeatherOps (warnings/maps), Weather Pulse
  - Level II volume files processed **on-device** for cross-sections (`RadarVolume.createCrossSection`, `radialsFor`) — Tier Two feature with 30-yr archive
  - Storm reports: `mping.ou.edu` (U. Oklahoma); maps: Mapbox (Pro) + MapKit/OpenMapTiles + PROJ
- **Data format:** standard NEXRAD Level III image products (`NidsImage`: productCode, radialAngles, numRangeBins, kmPerPixel, projection, symbology) + GeoJSON + protobuf.
- **Monetization:** server-driven `FeatureFlags` + IAP tiers. Loop length defaults to 6 frames and is user-configurable; the current maximum for tiled products is 40 frames (RadarScope 5.6.2 changelog). The paywall exists mostly because *they pay to process and serve feeds* — we can go straight to the public sources they themselves use as fallbacks.
- **Fidelity checklist:** their bundled help docs enumerate the full product catalog (reflectivity / velocity / precip / dual-pol / classic / TDWR / international) and a custom color-palette spec. NWS standard palettes are public domain.
