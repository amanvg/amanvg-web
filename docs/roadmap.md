# Roadmap

1. Add a national MRMS composite view so users can see weather across the country, not just around one radar — details in `docs/data-tracks.md`.

## Performance: 24 h load & playback

1. Stop background bounds warming from slowing tile loading when a long frame history is first opened.
2. Make loading a long frame history faster by fetching its daily listings together and reusing recent listings.
3. Make fast playback smoother by preparing neighboring frames before they are shown and showing a quick placeholder image while tiles load.
4. Shorten the 24-hour replay by skipping some scans in that long view while keeping every scan for the 1-hour and 6-hour views.
