//! # entei-rustedtube-dlp
//!
//! A pure-Rust YouTube and media extractor for Entei, powered by an embedded
//! QuickJS engine for YouTube's player JavaScript challenges.
//!
//! This crate re-exports the full pipeline behind two high-level async
//! functions so Entei modules can call directly without wiring up the
//! individual sub-crates:
//!
//! - [`extract_video_info`] — fetch the full info dict (title, formats,
//!   subtitles, thumbnails, metadata) for a URL.
//! - [`extract_stream_urls`] — extract direct media stream URLs, optionally
//!   filtered by a yt-dlp format-selector expression.
//!
//! # Example
//!
//! ```no_run
//! use entei_rustedtube_dlp::extract_video_info;
//!
//! #[tokio::main]
//! async fn main() -> anyhow::Result<()> {
//!     let info = extract_video_info("https://www.youtube.com/watch?v=dQw4w9WgXcQ").await?;
//!     println!("Title: {}", info.title);
//!     for f in &info.formats {
//!         println!("  {} ({} {}p)", f.format_id, f.ext, f.height.unwrap_or(0));
//!     }
//!     Ok(())
//! }
//! ```

pub use entei_rustedtube_core::{
    Chapter, Extraction, Format, FormatSelector, HttpClient, InfoDict, Playlist, Protocol,
    Selection, Subtitle, Thumbnail,
};
pub use entei_rustedtube_extractor::{ExtractContext, ExtractOptions, Extractor};

/// Convenience alias: the video info dict returned by [`extract_video_info`].
pub type VideoInfo = InfoDict;

use anyhow::Result;

/// Extract video metadata (title, formats, subtitles, etc.) for `url`.
///
/// This is the high-level entry point: it creates an HTTP client and a
/// QuickJS runtime, finds the matching extractor, and returns the full
/// [`VideoInfo`] dict (equivalent to yt-dlp's info dict).
///
/// # Errors
///
/// Returns an error if no extractor matches the URL or the extraction fails
/// (network error, unsupported site, etc.).
pub async fn extract_video_info(url: &str) -> Result<VideoInfo> {
    let http = HttpClient::new()?;
    let js = entei_rustedtube_jsruntime::QuickJsRuntime::new();
    match run_extract(url, &http, &js).await? {
        Extraction::Video(info) => Ok(*info),
        Extraction::Playlist(_) => {
            anyhow::bail!("URL resolved to a playlist, not a single video")
        }
    }
}

/// Extract direct media stream URLs for `url`.
///
/// `format_selector` uses yt-dlp format-selection syntax (e.g. `"bv*+ba/b"`,
/// `"[height<=720]"`, `"137+140"`). When `None`, the default best video+audio
/// (`bv*+ba/b`) is used.
///
/// # Errors
///
/// Returns an error if no extractor matches, extraction fails, or no formats
/// satisfy the selector expression.
pub async fn extract_stream_urls(url: &str, format_selector: Option<&str>) -> Result<Vec<String>> {
    let http = HttpClient::new()?;
    let js = entei_rustedtube_jsruntime::QuickJsRuntime::new();
    let info = match run_extract(url, &http, &js).await? {
        Extraction::Video(info) => *info,
        Extraction::Playlist(_) => {
            anyhow::bail!("URL resolved to a playlist, not a single video")
        }
    };
    let spec = format_selector.unwrap_or(entei_rustedtube_core::DEFAULT_FORMAT);
    let selector = FormatSelector::parse(spec).map_err(|e| anyhow::anyhow!(e))?;
    let selection = selector
        .select(&info.formats)
        .ok_or_else(|| anyhow::anyhow!("no formats matched selector '{spec}'"))?;
    Ok(selection.formats.iter().map(|f| f.url.clone()).collect())
}

/// Shared internal: set up context and run the matching extractor.
async fn run_extract(
    url: &str,
    http: &HttpClient,
    js: &dyn entei_rustedtube_jsruntime::JsRuntime,
) -> Result<Extraction> {
    let extractor = entei_rustedtube_extractor::find_extractor(url)
        .ok_or_else(|| anyhow::anyhow!("unsupported URL: no extractor matched"))?;
    let ctx = ExtractContext {
        http,
        js,
        options: ExtractOptions::default(),
    };
    Ok(extractor.extract(url, &ctx).await?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn video_info_alias_is_info_dict() {
        // Compile-time: VideoInfo is a type alias for InfoDict.
        fn assert_same_type<T>(_: std::marker::PhantomData<T>) {}
        assert_same_type::<VideoInfo>(std::marker::PhantomData);
        assert_same_type::<InfoDict>(std::marker::PhantomData);
    }
}
