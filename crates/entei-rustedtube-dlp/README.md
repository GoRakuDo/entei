# entei-rustedtube-dlp

[![License: Unlicense](https://img.shields.io/badge/license-Unlicense-blue.svg)](LICENSE)

A pure-Rust YouTube and media extractor for **Entei** — a ground-up
reimplementation of [yt-dlp](https://github.com/yt-dlp/yt-dlp)'s architecture,
powered by an **embedded QuickJS engine** compiled into the binary (no external
Node/Deno/Bun runtime required).

Forked from [nhodges/yt-dlv](https://github.com/nhodges/yt-dlv) and maintained
inside the Entei monorepo at `crates/entei-rustedtube-dlp` as a first-class
in-tree Entei module dependency (no external sibling checkout).

## Architecture

| Crate | Responsibility |
|-------|----------------|
| `entei-rustedtube-core` | Info-dict contract, `-f` format-selection language, output-filename templating, shared HTTP client. |
| `entei-rustedtube-jsruntime` | `JsRuntime` trait + embedded **QuickJS** backend (default) + external-runtime scaffold (Deno/Node/Bun). |
| `entei-rustedtube-extractor` | `Extractor` trait + registry: YouTube (InnerTube clients, `streamingData`, playlists, `base.js` sig/nsig solving) + generic catch-all. |
| `entei-rustedtube-download` | Download engine: ranged/resumable HTTP and native HLS (m3u8) segment downloader, with progress. |
| `entei-rustedtube-cli` | The `entei-rustedtube-dlp` binary: orchestrator, `-F` listing, ffmpeg mux. |

## Library API (for Entei modules)

```rust
use entei_rustedtube_dlp::{extract_video_info, extract_stream_urls};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    // Full info dict (title, formats, subtitles, thumbnails, metadata):
    let info = extract_video_info("https://youtu.be/dQw4w9WgXcQ").await?;
    println!("Title: {}", info.title);

    // Direct stream URLs (default: best video+audio `bv*+ba/b`):
    let urls = extract_stream_urls("https://youtu.be/dQw4w9WgXcQ", None).await?;
    for url in &urls {
        println!("Stream: {url}");
    }

    // With a yt-dlp format selector:
    let urls = extract_stream_urls(
        "https://youtu.be/dQw4w9WgXcQ",
        Some("[height<=720]"),
    ).await?;
    Ok(())
}
```

## CLI usage

```sh
# List available formats
entei-rustedtube-dlp.exe -F https://www.youtube.com/watch?v=ID

# Download best video+audio (merged)
entei-rustedtube-dlp.exe -f 'bv*+ba/b' https://youtu.be/ID

# Extract audio only
entei-rustedtube-dlp.exe -x --audio-format mp3 https://youtu.be/ID

# Dump info JSON (no download)
entei-rustedtube-dlp.exe -j --skip-download https://youtu.be/ID
```

## Requirements

- **Rust** (stable) + a C compiler (`cc`/`clang`) + `make` — QuickJS and SQLite
  build from source.
- **ffmpeg** on `PATH` — only needed to merge separate video+audio streams.

## Build

```sh
cargo build --release -p entei-rustedtube-cli   # binary at ./target/release/entei-rustedtube-dlp
```

## Development

```sh
cargo test --workspace                              # unit + integration tests
cargo clippy --workspace --all-targets -- -D warnings
cargo fmt --all --check
```

## License

Released into the public domain under the [Unlicense](LICENSE).
