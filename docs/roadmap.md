# Roadmap

Saved 2026-12-25 (supersedes the "Next" notes in `backend/README.md` /
`frontend/README.md`, which are kept as history). Order is by
risk/dependency, not by feature size: fix correctness and cheap
vertical slices before new data sources.

1. **MRMS composite (Track B).** Dedicated GRIB2.gz decoding spike
   (Lambert projection + packing; NOAA ImageServer export returns 400).
   See `docs/data-tracks.md`. Higher risk than the Level II work — do
   not start until the Level II path is exercised end-to-end.

2. **Radar station selector: "Show/Hide Radar Buttons" next to
   "Use My Location" (RadarScope).** Investigate how RadarScope's
   station selector works — the toggle next to its "Use My
   Location" button that shows/hides radar-station buttons on the
   map — rather than our current dropdown + text search + ◎
   Nearest button in the toolbar. Questions to answer: are the
   buttons map-anchored markers (tap a station on the map to
   select it) or a toolbar row? Do they show coverage circles,
   liveness/status, or distance? What happens at different zoom
   levels (all ~170 sites vs. only those in view)? Which site is
   highlighted as active, and does selecting one fly to it?
   Compare against `frontend/src/main.ts` (`radarSelect`,
   `radarSearch`, `locateBtn`, `setRadarMarker`) and
   `/api/radars` (registry + `?lat=&lon=` nearest probe); decide
   whether to replace the dropdown with on-map station buttons
   or add them alongside it. REA against the RadarScope binary /
   `docs/radarscope-findings.md` if the UI behaviour isn't
   observable from screenshots alone.
