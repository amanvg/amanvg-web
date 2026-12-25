# Roadmap

Order is by risk/dependency, not by feature size: fix correctness and
cheap vertical slices before new data sources.

1. **MRMS composite (Track B).** Dedicated GRIB2.gz decoding spike
   (Lambert projection + packing; NOAA ImageServer export returns 400).
   See `docs/data-tracks.md`. Higher risk than the Level II work — do
   not start until the Level II path is exercised end-to-end.

2. ✅ **Radar station selector: "Show/Hide Radar Buttons" next to
   "Use My Location" (RadarScope).** Done: a `Show/Hide radar
   buttons` toggle sits next to ◎ Nearest and shows map-anchored
   site buttons (`refreshStationButtons` in `frontend/src/main.ts`),
   viewport-culled on `moveend` so a zoomed-out view doesn't dump
   all ~170 sites. Clicking a button selects it and flies to it
   (zoom 6); the active site is highlighted. Additive — the
   dropdown + text search remain for deep-linking/keyboard use.
   No coverage circles and no liveness probe: `/api/radars`
   defaults to `status: "unknown"`, and probing every site just
   for dots would be ~170 upstream listings; buttons show a
   status dot only when the API reports one.
