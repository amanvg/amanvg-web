//! radard CLI — manual exercise of the backend: fetch + disk-cache,
//! Level II source adapters, rendering, and the axum service.
//!
//! The CLI stays useful for cache inspection, pre-warming, and one-off
//! renders even once the HTTP service is the primary interface.

use std::path::PathBuf;
use std::time::Duration;

use anyhow::{Context, Result};
use chrono::{DateTime, NaiveDate, Utc};
use clap::{Parser, Subcommand};

use radard::cache::DiskCache;
use radard::fetch::{Fetcher, Source};

#[derive(Parser)]
#[command(
    name = "radard",
    version,
    about = "Fetch, decode and serve public-domain weather radar data"
)]
struct Cli {
    /// Cache directory (default: $RADARD_CACHE_DIR or the platform cache dir)
    #[arg(long, global = true)]
    cache_dir: Option<PathBuf>,

    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Fetch a URL through the good-citizen cache
    Fetch {
        url: String,
        /// Max cache age in seconds before revalidation (default: 300)
        #[arg(long, default_value_t = 300)]
        ttl: u64,
        /// Revalidate even if the cache is fresh (conditional GET)
        #[arg(long)]
        force: bool,
        /// Also write the body to this file
        #[arg(long)]
        save_as: Option<PathBuf>,
    },
    /// Show cached metadata for a URL
    Info { url: String },
    /// Delete all cached entries (requires --yes)
    Clear {
        #[arg(long)]
        yes: bool,
    },
    /// List Level II volumes for a site (today by default)
    Scans {
        /// Four-letter site id, e.g. KDDC
        radar: String,
        /// Date as YYYY-MM-DD (default: today, UTC)
        #[arg(long)]
        date: Option<String>,
    },
    /// Render the lowest-tilt PNG for a site
    Render {
        /// Four-letter site id, e.g. KDDC
        radar: String,
        /// Volume time (RFC 3339, e.g. 2026-12-25T00:03:21Z); default: latest
        #[arg(long)]
        time: Option<String>,
        /// Product to render: reflectivity or velocity (default: reflectivity)
        #[arg(long, default_value = "reflectivity")]
        product: String,
        /// Square PNG size in pixels (default: 1024)
        #[arg(long, default_value_t = 1024)]
        size: u32,
        /// Output PNG path (default: stdout metadata only is not written;
        /// a file is required)
        #[arg(long)]
        out: PathBuf,
    },
    /// Run the HTTP service (GET /api/radars, /api/frames, /api/frame.png)
    Serve {
        /// Bind address
        #[arg(long, default_value = "127.0.0.1:8080")]
        bind: String,
    },
}

#[tokio::main]
async fn main() -> Result<()> {
    let cli = Cli::parse();
    let root = cli.cache_dir.unwrap_or_else(radard::cache::default_root);

    match cli.cmd {
        Cmd::Fetch {
            url,
            ttl,
            force,
            save_as,
        } => {
            let cache = DiskCache::at(root.join("cache"))?;
            let fetcher = Fetcher::new(cache)?;
            // --force means "ignore --ttl": max_age 0 makes every fetch a
            // conditional GET (cheap when upstream answers 304), never a
            // blind re-download.
            let max_age = if force {
                Duration::ZERO
            } else {
                Duration::from_secs(ttl)
            };
            let fetched = fetcher.get(&url, max_age).await?;
            println!("source: {}", source_label(fetched.source));
            println!("bytes:  {}", fetched.bytes.len());
            println!("url:    {}", fetched.url);
            if let Some(path) = &save_as {
                std::fs::write(path, &fetched.bytes)
                    .with_context(|| format!("writing {}", path.display()))?;
                println!("saved:  {}", path.display());
            }
            Ok(())
        }
        Cmd::Info { url } => {
            let cache = DiskCache::at(root.join("cache"))?;
            match cache.meta(&url) {
                Some(meta) => println!("{}", serde_json::to_string_pretty(&meta)?),
                None => {
                    println!("not cached: {url}");
                    std::process::exit(1);
                }
            }
            Ok(())
        }
        Cmd::Clear { yes } => {
            if !yes {
                anyhow::bail!("refusing to clear without --yes");
            }
            let cache = DiskCache::at(root.join("cache"))?;
            // clear == prune everything: use a zero max age.
            let removed = cache.prune(Duration::ZERO)?;
            println!(
                "removed {removed} cached entr(ies) from {}",
                cache.root().display()
            );
            Ok(())
        }
        Cmd::Scans { radar, date } => {
            let cache = DiskCache::at(root.join("cache"))?;
            let fetcher = Fetcher::new(cache)?;
            let site = radard::sources::validate_site(&radar)?;
            let date = match date.as_deref() {
                Some(d) => NaiveDate::parse_from_str(d, "%Y-%m-%d")
                    .with_context(|| format!("parsing --date {d}"))?,
                None => Utc::now().date_naive(),
            };
            let scans = radard::sources::list_scans(&fetcher, &site, date).await?;
            for scan in &scans {
                println!("{}\t{}\t{}", scan.time.to_rfc3339(), scan.key, scan.url());
            }
            println!("{} volume(s) for {site} on {date}", scans.len());
            Ok(())
        }
        Cmd::Render {
            radar,
            time,
            product,
            size,
            out,
        } => {
            let product: nexrad::model::data::Product = product
                .parse()
                .with_context(|| format!("unknown product: {product} (use reflectivity or velocity)"))?;
            let cache = DiskCache::at(root.join("cache"))?;
            let fetcher = Fetcher::new(cache)?;
            let site = radard::sources::validate_site(&radar)?;
            let scan = match time.as_deref() {
                Some(t) => {
                    let when: DateTime<Utc> = DateTime::parse_from_rfc3339(t)
                        .with_context(|| format!("parsing --time {t} (use RFC 3339)"))?
                        .with_timezone(&Utc);
                    let scans =
                        radard::sources::list_scans(&fetcher, &site, when.date_naive()).await?;
                    scans
                        .into_iter()
                        .find(|s| s.time == when)
                        .ok_or_else(|| anyhow::anyhow!("no {site} volume at {when}"))?
                }
                None => radard::sources::latest_scan(&fetcher, &site).await?,
            };
            let fetched = radard::sources::fetch_scan(&fetcher, &scan).await?;
            let frame = radard::render::render_product(&fetched.bytes, &site, product, size)?;
            std::fs::write(&out, &frame.png)
                .with_context(|| format!("writing {}", out.display()))?;
            println!("source:   {}", source_label(fetched.source));
            println!("volume:   {}", scan.key);
            println!("time:     {}", frame.time.to_rfc3339());
            println!("elevation: {:?} deg", frame.elevation_degrees);
            println!(
                "bounds:   west={} south={} east={} north={}",
                frame.bounds.west, frame.bounds.south, frame.bounds.east, frame.bounds.north
            );
            println!("saved:    {}", out.display());
            Ok(())
        }
        Cmd::Serve { bind } => {
            let cache = DiskCache::at(root.join("cache"))?;
            let fetcher = Fetcher::new(cache)?;
            let frame_cache = DiskCache::at(root.join("frames"))?;
            radard::api::serve(fetcher, frame_cache, &bind).await
        }
    }
}

fn source_label(source: Source) -> &'static str {
    match source {
        Source::CacheFresh => "cache (fresh — no request made)",
        Source::Revalidated304 => "upstream 304 (revalidated)",
        Source::Network => "network (updated)",
        Source::CacheStaleOnError => "cache (stale — upstream failed)",
    }
}
