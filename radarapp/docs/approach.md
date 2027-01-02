# Approach: backend-first, as a walking skeleton

**Decision: backend first — but only until real pixels appear on a map.**

Why:
1. **Data access is the only real risk.** Verified 2026-12-25: Unidata Level III bucket = publicly listable ✅; NOAA Level II bucket = listing denied, object access unverified ⚠️; MRMS via NOAA ImageServer = responding ✅. De-risk the uncertain part first; the map UI is commodity.
2. **Rust's advantage is the backend.** The `nexrad` crate (download → decode → composite → render) is exactly the part that would take weeks in any other language. That's why we chose Rust.
3. **The API contract must be designed against real data shapes**, not guesses. A frontend built on assumptions gets reworked.

But we do **not** build "the whole backend" before touching the frontend:
- The backend phase ends the moment the pipeline produces its first real reflectivity PNG.
- The next step puts that PNG on a map — the first end-to-end moment, ~2 days in.
- After that we iterate in vertical slices (one feature end-to-end at a time).
