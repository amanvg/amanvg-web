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

## Station switching (REA, 2026-12-25 follow-up)

Evidence: app binary `/Applications/RadarScope.app/Contents/MacOS/RadarScope` v5.8,
arm64 slice, SHA-256 `582b0630f044c4c232a265c4acd08ad805a98e3b3371c3a22ce9839610ec6f5f`
(Ghidra 12.2 via REA; 94 retained records exported to
`docs/radarscope-rea-evidence.json`). Framework symbol inventory from
`RadarScopeCoreMetal` arm64 slice (39,267,760 bytes; SHA-256 of the universal
file `bf7af907fb8d77070a3d04b3c31691f775e2c6d3ebab6ad5a6f6851f49027d8e`).
Framework function bodies were **not** decompiled — a cold Ghidra import of the
framework exceeded a 661 s client abort, and the JVM heap is capped at 2 GB
by REA's default, so this section is API-shape evidence only.

- **`station` ≠ radar site.** `station` hits are sounding (upper-air) stations
  (`RadarScopeData::Sounding::Station`, `SoundingStationFilterRule`). A radar
  site is `RadarScopeData::Radar`, a struct, wrapped in the unified
  `RadarScopeData::Source` enum (radar / satellite / composite / forecast
  model / MRMS / pulse variants).
- **Selection is per-pane, via `MapScene`.** Observed entry points (framework
  addresses from `nm`): `MapScene.select(source:inPaneAt:)` @ `0x1bb17c`,
  `MapScene.show(item:shouldZoom:radarSelectionBehavior:inPaneAt:)` @
  `0x1b9ff0`, `MapScene.closestRadar` @ `0x1bc4c4`,
  `MapScene.nearbyRadars` (app thunk @ `0x100515c60`), and
  `MapScene.fallbackSourceSelection` (app thunk @ `0x100515cfc`). The
  `inPaneAt:` parameter suggests switching targets one pane's source, not a
  single app-global current radar.
- **Policy knobs exist.** `MapScene.Configuration.radarSelectionMode`,
  `fallbackSourceSelection`, and
  `DataManager.Configuration.autoRadarSelectForLocation` — i.e. a fallback
  path when a source is unavailable, and location-driven re-selection.
  Bodies not read; behavior inferred from names only.
- **Site metadata drives behavior.** `RadarType` carries `productSuite`,
  `forcedRadarDataProvider`, `shouldAutomaticallySelect`, `supportsLevel2`,
  `isMobile`, `isStaionary` [sic], `minutesUntilStale` — not just lat/lon.
- **App binary is mostly a shell.** Real switch logic is in the framework;
  the one `MapScene.show` caller decompiled in the app (`0x1002136a8`) was
  CarPlay route display, not station switching. Entry points seen:
  `ListViewController` row selection, map tap via
  `RadarSelectionNodeContainer` / `MapGestureController` / callout, and
  auto-select on location.
- **Already matched in our version:** loop cap of 40 frames (our commit
  `fe1fe46`, same maximum as RadarScope 5.6.2 changelog).

**Unknowns (need framework bodies, not yet read):** whether product, loop
position, camera, and follow-mode reset or survive a switch; product
validation against the new site's `productSuite`; fallback trigger and target;
fetch keying/relaunch on switch.

## Station switching — step 2: symbol map + targeted disassembly

Local tools only (`nm` + `swift-demangle`, `otool -tv` on a `lipo -thin
arm64` copy); no Ghidra import. `select` is 1,234 instructions with exactly
two callers.

- **State model (observed).** `MapScene` is Combine `@Published` state:
  `configuration`, `sceneData`, `panes`, `animationState`, `mode`
  (`Radar.Mode?`), `vcp`, `frameIndex`. `MapScene.Configuration.allPanes`
  holds per-pane `Pane.Configuration`, which has `source`, `radarProduct`,
  `currentSourceType`, `selectedTileProducts`. `Pane` back-references its
  `scene` and has `paneIndex` / `isProductScrubbing`. `DataManager` is also
  `@Published` (`configuration`, `allScenes`); its `Configuration` has the
  global `radarDataProvider` and `autoRadarSelectForLocation`.
- **`Radar` is a `Codable` site record.** `Radar.allCases`, `Radar.Item`
  = (`Radar`, `Radar.Status`), and `Radar.Item.DownloadConfiguration` holds
  a *per-site* `downloadMode` and `radarDataProvider` override on top of the
  global provider. `Radar.filter(showTerminalDopplers:showResearchRadars:)`
  filters picker candidates.
- **`show(item:shouldZoom:radarSelectionBehavior:inPaneAt:)` (0x1b9ff0,
  1,123 instr) is camera + delegate.** It reads `Item.source`, computes
  `boundingMapRect(maxRadius:)` / `cameraToFit`, calls `show(mapRect:)` to
  frame the camera, then calls `select(source:inPaneAt:)`. The `shouldZoom`
  / `RadarSelectionBehavior` gating (enum cases are in metadata, not the
  symbol table) was not pinned down.
- **`select(source:inPaneAt:)` (0x1bb17c) is the core mutation.** Early
  bounds-check of `inPaneAt:` against the panes array, then
  `Pane.Configuration.source` setter, followed by a long per-`Source`-case
  switch that re-derives pane settings through generic Swift value-buffer
  projections (indirect witness-table calls — the specific properties are
  not reliably recoverable from raw assembly). No direct call to a
  `frameIndex` setter or `showFirstFrame` appears in its call list; a
  camera-related tail (CGRect.center, `Camera.scrollSettings`) is present.
  So: source is set, pane settings are re-derived from the new source,
  but whether loop position / follow-mode survive is **not** proven.
- **Callers (only two).** `show(item:…)` at `0x1ba970`, and a key-path
  subscription closure at `0x238404` (uses `swift_getKeyPath`) — consistent
  with the `autoRadarSelectForLocation` path, not confirmed.
- **`fallbackSourceSelection` (0x1bebf0) is a real function** (~500+ instr),
  not a stub; its trigger/target were not read.
