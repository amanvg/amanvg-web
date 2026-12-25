//! Source adapters: NEXRAD Level II volumes from the public Unidata S3 bucket.
//!
//! Live-verified 2026-12-25 (see `docs/data-tracks.md`):
//!
//! * `https://unidata-nexrad-level2.s3.amazonaws.com/` — anonymous ListBucket
//!   works (`?list-type=2&prefix=YYYY/MM/DD/<SITE>/`), and object GETs are
//!   public (HEAD → 200, ~4 MB per volume).
//! * The old `noaa-nexrad-level2` bucket denies listing; the Unidata bucket
//!   is the one to use. `unidata-nexrad-level3` only carries 2020 sample
//!   files, so Level III is not a real-time source here.
//!
//! All traffic goes through [`Fetcher`](crate::fetch::Fetcher), so listings
//! and volumes inherit the good-citizen cache. Volumes are immutable once
//! published (the timestamp is in the filename), so they get a long TTL;
//! listings change every few minutes and get a short one.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{anyhow, Context, Result};
use chrono::{DateTime, Datelike, NaiveDate, NaiveDateTime, NaiveTime, TimeZone, Utc};

use crate::fetch::{Fetched, Fetcher};

/// Public, anonymous bucket holding the Level II archive.
pub const BUCKET: &str = "https://unidata-nexrad-level2.s3.amazonaws.com";

/// How long a bucket listing may be served from cache before revalidation.
pub const LISTING_TTL: Duration = Duration::from_secs(300);

/// Volume objects are immutable; a long TTL means a fetched volume is
/// essentially never re-downloaded, only revalidated if it ages out.
pub const VOLUME_TTL: Duration = Duration::from_secs(30 * 24 * 60 * 60);

/// One Level II volume in the bucket, e.g. key
/// `2026/12/25/KDDC/KDDC20261225_000321_V06`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScanRef {
    /// Full S3 key (path under the bucket).
    pub key: String,
    /// Four-letter site identifier, e.g. `KDDC`.
    pub site: String,
    /// Volume start time (from the filename), UTC.
    pub time: DateTime<Utc>,
    /// Archive version (`_V06`), if present in the filename.
    pub version: Option<u32>,
    /// LastModified as reported by the listing, if present.
    pub last_modified: Option<DateTime<Utc>>,
}

impl ScanRef {
    /// Object URL for this scan.
    pub fn url(&self) -> String {
        format!("{BUCKET}/{}", self.key)
    }
}

/// Parse a bucket key into a [`ScanRef`]. Returns `None` for keys that do not
/// match the `<YYYY>/<MM>/<DD>/<SITE>/<SITE><YYYYMMDD>_<HHMMSS>_V<n>` shape
/// (listings occasionally include other objects; those are skipped, not fatal).
pub fn parse_scan_key(key: &str) -> Option<ScanRef> {
    let name = key.rsplit('/').next()?;
    // KDDC20261225_000321_V06
    let (site, rest) = name.split_at(4.min(name.len()));
    if site.len() != 4 || !site.chars().all(|c| c.is_ascii_alphanumeric()) {
        return None;
    }
    let mut parts = rest.split('_');
    let date = NaiveDate::parse_from_str(parts.next()?, "%Y%m%d").ok()?;
    let time = NaiveTime::parse_from_str(parts.next()?, "%H%M%S").ok()?;
    // Exactly `<date>_<time>_V<n>` — this rejects `_MDM` sidecar objects
    // (e.g. `..._V06_MDM`), which are not volumes.
    let version = parts.next()?.strip_prefix('V')?.parse::<u32>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    // The path prefix must agree with the filename date/site; a mismatch
    // means we don't understand this key.
    let prefix_parts: Vec<&str> = key.rsplit('/').collect();
    if prefix_parts.get(1) != Some(&site) {
        return None;
    }
    Some(ScanRef {
        key: key.to_string(),
        site: site.to_string(),
        time: Utc.from_utc_datetime(&NaiveDateTime::new(date, time)),
        version: Some(version),
        last_modified: None,
    })
}

/// One page of a ListBucket response.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct ListingPage {
    pub scans: Vec<ScanRef>,
    pub truncated: bool,
    pub next_continuation_token: Option<String>,
}

/// Parse an S3 `ListBucketResult` XML document.
///
/// Deliberately minimal: only `<Contents>` entries with a parseable
/// `<Key>` become scans, plus `<IsTruncated>` / `<NextContinuationToken>`
/// for pagination. No XML crate needed for this well-formed, flat format.
pub fn parse_listing(xml: &str) -> Result<ListingPage> {
    let truncated = inner_text(xml, "IsTruncated").is_some_and(|v| v.trim() == "true");
    let next_continuation_token = inner_text(xml, "NextContinuationToken")
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());

    let mut scans = Vec::new();
    for chunk in xml.split("<Contents>").skip(1) {
        let Some(key) = inner_text(chunk, "Key") else {
            continue;
        };
        let Some(mut scan) = parse_scan_key(key.trim()) else {
            continue;
        };
        scan.last_modified = inner_text(chunk, "LastModified")
            .and_then(|v| DateTime::parse_from_rfc3339(v.trim()).ok())
            .map(|dt| dt.with_timezone(&Utc));
        scans.push(scan);
    }
    Ok(ListingPage {
        scans,
        truncated,
        next_continuation_token,
    })
}

fn inner_text(xml: &str, tag: &str) -> Option<String> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = xml.find(&open)? + open.len();
    let end = xml[start..].find(&close)? + start;
    Some(unescape_xml(&xml[start..end]))
}

fn unescape_xml(s: &str) -> String {
    s.replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
}

/// Percent-encode a query value (continuation tokens are base64-ish and may
/// contain `+`, `/`, `=`).
fn encode_query_value(v: &str) -> String {
    let mut out = String::with_capacity(v.len());
    for b in v.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// Parsed listings, keyed by `site|date`. Every tile request calls
/// [`list_scans`] to find its volume, so without this the bucket
/// XML would be re-parsed (and the cache re-looked-up) for every
/// tile of every frame — at playback rates that parsing, not the
/// render, dominated. Entries live for [`LISTING_TTL`], matching
/// the upstream listing's freshness; the Fetcher still coalesces
/// concurrent misses via single-flight.
struct ListingEntry {
    fetched_at: Instant,
    scans: Vec<ScanRef>,
}

fn listing_cache() -> &'static Mutex<HashMap<String, ListingEntry>> {
    static CACHE: OnceLock<Mutex<HashMap<String, ListingEntry>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn listing_cache_key(site: &str, date: NaiveDate) -> String {
    format!("{site}|{date}")
}

fn cached_listing(site: &str, date: NaiveDate) -> Option<Vec<ScanRef>> {
    let cache = listing_cache().lock().ok()?;
    let entry = cache.get(&listing_cache_key(site, date))?;
    (entry.fetched_at.elapsed() < LISTING_TTL).then(|| entry.scans.clone())
}

fn store_listing(site: &str, date: NaiveDate, scans: Vec<ScanRef>) {
    if let Ok(mut cache) = listing_cache().lock() {
        cache.insert(
            listing_cache_key(site, date),
            ListingEntry {
                fetched_at: Instant::now(),
                scans,
            },
        );
    }
}

/// List all Level II volumes for `site` on `date` (UTC), following
/// continuation tokens until the listing is exhausted. The listing request
/// itself goes through the cache, so repeated calls within
/// [`LISTING_TTL`] make no upstream request.
pub async fn list_scans(fetcher: &Fetcher, site: &str, date: NaiveDate) -> Result<Vec<ScanRef>> {
    let site = site.to_ascii_uppercase();
    if let Some(scans) = cached_listing(&site, date) {
        return Ok(scans);
    }
    let mut all = Vec::new();
    let mut token: Option<String> = None;
    loop {
        let mut url = format!(
            "{BUCKET}/?list-type=2&prefix={:04}/{:02}/{:02}/{site}/&max-keys=1000",
            date.year(),
            date.month(),
            date.day()
        );
        if let Some(t) = &token {
            url.push_str(&format!("&continuation-token={}", encode_query_value(t)));
        }
        let fetched = fetcher
            .get(&url, LISTING_TTL)
            .await
            .with_context(|| format!("listing {site} on {date}"))?;
        let page: ListingPage = parse_listing(&String::from_utf8_lossy(&fetched.bytes))
            .with_context(|| format!("parsing listing for {site} on {date}"))?;
        all.extend(page.scans);
        if !page.truncated {
            break;
        }
        match page.next_continuation_token {
            Some(t) => token = Some(t),
            None => break,
        }
    }
    all.sort_by_key(|s| s.time);
    store_listing(&site, date, all.clone());
    Ok(all)
}

/// Fetch a single volume through the cache and return its raw bytes.
pub async fn fetch_scan(fetcher: &Fetcher, scan: &ScanRef) -> Result<Fetched> {
    fetcher
        .get(&scan.url(), VOLUME_TTL)
        .await
        .with_context(|| format!("fetching {}", scan.key))
}

/// The newest volume available for `site` — today first, then yesterday
/// (a volume can straddle UTC midnight at first light).
pub async fn latest_scan(fetcher: &Fetcher, site: &str) -> Result<ScanRef> {
    let today = Utc::now().date_naive();
    for date in [today, today.pred_opt().unwrap_or(today)] {
        let scans = list_scans(fetcher, site, date).await?;
        if let Some(latest) = scans.into_iter().max_by_key(|s| s.time) {
            return Ok(latest);
        }
    }
    Err(anyhow!(
        "no Level II volumes found for {site} today or yesterday"
    ))
}

/// Validate and normalize a site id against the nexrad registry.
pub fn validate_site(site: &str) -> Result<String> {
    let upper = site.to_ascii_uppercase();
    if nexrad::model::meta::registry::site_by_id(&upper).is_none() {
        return Err(anyhow!("unknown radar site: {site}"));
    }
    Ok(upper)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_real_volume_key() {
        let scan = parse_scan_key("2026/12/25/KDDC/KDDC20261225_000321_V06").unwrap();
        assert_eq!(scan.site, "KDDC");
        assert_eq!(scan.time.to_rfc3339(), "2026-12-25T00:03:21+00:00");
        assert_eq!(scan.version, Some(6));
        assert_eq!(
            scan.url(),
            "https://unidata-nexrad-level2.s3.amazonaws.com/2026/12/25/KDDC/KDDC20261225_000321_V06"
        );
    }

    #[test]
    fn rejects_mdm_sidecars() {
        assert!(parse_scan_key("2026/12/25/KDDC/KDDC20261225_000321_V06_MDM").is_none());
    }

    #[test]
    fn rejects_malformed_keys() {
        assert!(parse_scan_key("2026/12/25/KDDC/readme.txt").is_none());
        assert!(parse_scan_key("2026/12/25/KDDC/KDDC2026_000321_V06").is_none());
        // Prefix/filename site mismatch.
        assert!(parse_scan_key("2026/12/25/KOKX/KDDC20261225_000321_V06").is_none());
        assert!(parse_scan_key("").is_none());
    }

    #[test]
    fn parses_listing_page_with_pagination() {
        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>unidata-nexrad-level2</Name>
<Prefix>2026/12/25/KDDC/</Prefix><NextContinuationToken>abc+def/ghi=</NextContinuationToken>
<KeyCount>2</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>true</IsTruncated>
<Contents><Key>2026/12/25/KDDC/KDDC20261225_000321_V06</Key><LastModified>2026-12-25T00:11:47.000Z</LastModified><ETag>&quot;3884d6f86fcba6bf344bc0409fdfb154&quot;</ETag><Size>4298529</Size></Contents>
<Contents><Key>2026/12/25/KDDC/KDDC20261225_001154_V06</Key><LastModified>2026-12-25T00:20:26.000Z</LastModified><Size>4471573</Size></Contents>
</ListBucketResult>"#;
        let page = parse_listing(xml).unwrap();
        assert!(page.truncated);
        assert_eq!(
            page.next_continuation_token.as_deref(),
            Some("abc+def/ghi=")
        );
        assert_eq!(page.scans.len(), 2);
        assert_eq!(
            page.scans[0].last_modified.unwrap().to_rfc3339(),
            "2026-12-25T00:11:47+00:00"
        );
        assert_eq!(page.scans[1].time.to_rfc3339(), "2026-12-25T00:11:54+00:00");
    }

    #[test]
    fn parses_empty_listing() {
        let xml = r#"<ListBucketResult><Prefix>2026/12/25/KDDC/</Prefix><KeyCount>0</KeyCount><IsTruncated>false</IsTruncated></ListBucketResult>"#;
        let page = parse_listing(xml).unwrap();
        assert!(page.scans.is_empty());
        assert!(!page.truncated);
        assert_eq!(page.next_continuation_token, None);
    }

    #[test]
    fn continuation_token_is_percent_encoded() {
        assert_eq!(encode_query_value("abc+def/ghi="), "abc%2Bdef%2Fghi%3D");
        assert_eq!(encode_query_value("plain-1_2.~"), "plain-1_2.~");
    }

    #[test]
    fn listing_cache_round_trips_within_ttl() {
        let date = NaiveDate::from_ymd_opt(2026, 12, 25).unwrap();
        let scan = parse_scan_key("2026/12/25/KDDC/KDDC20261225_000321_V06").unwrap();
        store_listing("KDDC", date, vec![scan.clone()]);
        assert_eq!(cached_listing("KDDC", date), Some(vec![scan]));
        // A different site/date is not served from this entry.
        assert_eq!(cached_listing("KDIX", date), None);
        assert_eq!(
            cached_listing("KDDC", date.succ_opt().unwrap()),
            None
        );
    }

    #[test]
    fn validate_site_normalizes_case_and_rejects_unknown() {
        assert_eq!(validate_site("kddc").unwrap(), "KDDC");
        assert!(validate_site("XXXX").is_err());
        assert!(validate_site("").is_err());
    }
}
