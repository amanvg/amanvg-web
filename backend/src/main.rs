//! radard CLI — manual exercise of the fetch + disk-cache chunk.
//!
//! Later chunks grow this into (or replace it with) the axum service; the
//! CLI stays useful for cache inspection and pre-warming.

use std::path::PathBuf;
use std::time::Duration;

use anyhow::{Context, Result};
use clap::{Parser, Subcommand};

use radard::cache::DiskCache;
use radard::fetch::{Fetcher, Source};

#[derive(Parser)]
#[command(
    name = "radard",
    version,
    about = "Fetch + disk-cache public radar source data"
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
