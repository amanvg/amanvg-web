# Roadmap

1. Add a national MRMS composite view so users can see weather across the country, not just around one radar — details in `docs/data-tracks.md`.

## Tilt 1 reflectivity

1. Prominently show the station, actual scan elevation, scan age, update time, and scan mode (when available) so the displayed Tilt 1 frame is always identifiable.
2. Improve map readability for town names, roads, and the dBZ legend, using RadarScope's Tilt 1 view as the readability reference.
3. Compare echo fidelity against RadarScope at the same station and scan time before treating Tilt 1 reflectivity as matching.

## Performance: 24 h load & playback

1. Stop background bounds warming from slowing tile loading when a long frame history is first opened.
2. Make loading a long frame history faster by fetching its daily listings together and reusing recent listings.
3. Make fast playback smoother by preparing neighboring frames before they are shown and showing a quick placeholder image while tiles load.
4. Shorten the 24-hour replay by skipping some scans in that long view while keeping every scan for the 1-hour and 6-hour views.
5. Mark the displayed frames as stale while a refresh of the current radar is in flight so a slow refresh never looks like fresh data.
