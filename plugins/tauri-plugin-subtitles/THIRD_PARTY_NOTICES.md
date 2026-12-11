# Third-party notices — `tauri-plugin-subtitles`

This crate incorporates source code derived from third-party projects. The
attribution requirements below are met by the in-file headers plus this notice;
this file does not replace any project `LICENSE`.

## subomatic-core — JimakuSync implementation

The files in `src/jimaku_sync/` — specifically `src/jimaku_sync/vad.rs` (voice
activity detection) and `src/jimaku_sync/align.rs` (the alignment engine) — are
the **JimakuSync** implementation, **derived from `subomatic-core`**, part of the
Subomatic project. JimakuSync is Entei's internal name for this imported timing
synchronization component.

- **Copyright:** 2026 Luca Gibelli
- **License:** Apache License, Version 2.0
- **Upstream:** the `subomatic-core` crate as vendored at Entei commit `261459d0`
  (`vendor/subomatic/crates/subomatic-core`).

Only the voice-activity detectors and the alignment engine were imported into
JimakuSync. The upstream subtitle model, the SRT/VTT/ASS/MicroDVD parsers, the
format converters and the WASM bindings were **not** imported — Entei already
parses subtitles natively, and the WASM path is being retired.

### `earshot` crate — neural voice-activity detector

The `EarshotVad` detector in `src/jimaku_sync/vad.rs` — the JimakuSync port of
subomatic-core's `EarshotVad`, including its 16 kHz resampling pre-processing
and its 16 ms / 256-sample frame handling — is **derived from `subomatic-core`
(c) Luca Gibelli, Apache-2.0** (see the section above), and depends on the
external [`earshot`](https://crates.io/crates/earshot) crate (version 1) as its
neural inference backend. `earshot` is pulled in behind the optional `earshot`
feature (on by default); with the feature off JimakuSync falls back to
`EnergyVad`.

- **Crate:** `earshot` 1.x from crates.io (pure Rust, FFI-free neural VAD)
  - **Copyright:** 2025-2026 pyke.io
  - **License:** MIT OR Apache-2.0 (dual-licensed; the `Apache-2.0` option is used
    here, consistent with this crate)
- **Used by:** `src/jimaku_sync/vad.rs` (`EarshotVad`, behind `feature = "earshot"`)

Per section 4(d) of the Apache License, 2.0, anyone who redistributes this
crate or a derivative work must retain this attribution notice and the
`SPDX-License-Identifier: Apache-2.0` headers carried at the top of each derived
file.

The JimakuSync code keeps a `#![forbid(unsafe_code)]` guarantee: it contains no
`unsafe` blocks, matching the upstream crate's purity.
