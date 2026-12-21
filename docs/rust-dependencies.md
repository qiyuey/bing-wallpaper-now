# Rust dependency decisions

Dependency versions reviewed on 2026-12-21.

## Minimum Rust version

The application requires Rust 1.94. Both
[`tauri-plugin-dialog 2.9.0`](https://docs.rs/crate/tauri-plugin-dialog/2.9.0/source/Cargo.toml)
and its dependency `tauri-plugin-fs 2.8.0` declare this minimum on macOS
Apple Silicon and Windows x64 and ARM64. Tauri 2.13.1 and `tauri-build 2.8.1`
require Rust 1.92. Edition 2024 requires Rust 1.85.

Run the following check on each supported platform to verify the minimum toolchain.

```bash
cargo +1.94.0 check --manifest-path src-tauri/Cargo.toml --locked --all-targets
```

CI and release builds use stable Rust. Recheck the minimum when updating
dependencies, including those selected by target-specific features.

## macOS menu bar

The macOS target uses the same `tray-icon` version as Tauri. Its
`Icon::from_rgba_with_scale` keeps the 44×44 template at a logical size of
18×18 points. Tauri's default RGBA conversion drops that density information.
When upgrading Tauri, check that the tray dependency still resolves to a
single version and run `npm run test:e2e:native` on macOS. The test reads the
actual AppKit image size and template flag before hiding the test icon.

## Image codecs

`image` disables default features and enables only `jpeg` and `png`:

- Bing wallpaper downloads use JPEG; their temporary files are identified from
  headers before reading dimensions.
- Bundled macOS and Windows tray icons use PNG and are decoded to RGBA.

The resolved image features contain only these two codecs. Compared with the
previous default feature graph, Cargo metadata contains 66 fewer packages,
including AVIF, EXR, TIFF, WebP, and Rayon dependencies. This is a dependency-count
comparison, not a measured binary-size or build-time improvement.

Regression tests cover JPEG header/dimension reading and decoding all three
platform tray PNGs. Other image formats are no longer supported by this dependency
configuration; adding a new input format requires an explicit feature and test.

## Chrono to Jiff assessment

Decision: retain Chrono for now. Jiff is a viable future migration for scheduling
and time-zone handling, but there is no demonstrated correctness or performance
problem requiring a replacement today. No Jiff dependency was added.

The assessment uses Jiff 0.2.37 documentation and the current application code.
Chrono references occur in eight Rust source files, spanning scheduler logic,
runtime state, index serialization, UI timestamps, date keys, and tests.

| Area | Possible Jiff mapping | Compatibility requirement |
| --- | --- | --- |
| UTC index `last_updated` | `Timestamp` with Serde | Read existing v4/v5/v6 RFC 3339 timestamps; retain the existing schema |
| In-memory last update time | `Timestamp`, converted to system zone when needed | Compare local calendar dates, not elapsed 24-hour intervals |
| Runtime timestamp strings | RFC 3339 parsing and explicit formatting | Accept existing offsets and fractional seconds; preserve the persisted format contract |
| Next-day 00:05 scheduler | Civil date plus explicit time-zone disambiguation | Define behavior for skipped and repeated local times |
| UI timestamp and date keys | `strftime` on local zoned time | Preserve `%Y-%m-%d %H:%M:%S` and `%Y%m%d` output |

### Benefits and costs

Jiff exposes time-zone and daylight-saving-aware arithmetic and explicit handling
of ambiguous local times. This fits the scheduler's next-day 00:05 calculation.
However, the existing Chrono implementation already constructs the next calendar
date and handles failed or ambiguous conversions. A migration should specify the
desired edge-case policy rather than assume the present implementation is broken.

Persisted instants should remain RFC 3339 compatible. Serializing Jiff `Zoned`
directly can add a bracketed IANA zone identifier, which must not silently replace
the existing format. Use `Timestamp` or an explicit serialization adapter where
appropriate, and decide whether preserving the original textual offset matters.

On Windows, Jiff normally embeds an IANA time-zone database because the OS lacks
the standard Unix database. Measure its binary-size impact and verify Windows
zone detection. macOS normally uses the system database. System-zone changes
while the app is running also need regression coverage.

The current macOS dependency graph uses Chrono only through this application, so
a complete migration could remove it there. A partial migration would keep both
libraries. No size or speed advantage is established without a prototype.

### Acceptance criteria for a future migration

1. Preserve v4/v5 index import, v6 index read/write and runtime-state compatibility, including
   non-UTC offsets, fractional seconds, invalid values, and future timestamps.
2. Test ordinary midnight, DST gaps/folds, and a skipped calendar date using
   explicit zones and fixed instants, independent of the host's current time.
3. Preserve catch-up intervals, hourly scheduling, retry behavior, and local date
   comparisons after a system time-zone change.
4. Compare macOS/Windows release artifacts and run native notification, startup,
   automatic update, and tray update regression paths.

### Sources

- [Cargo rust-version contract](https://doc.rust-lang.org/cargo/reference/rust-version.html)
- [Image features](https://docs.rs/crate/image/0.25.10/features)
- [Jiff overview and datetime types](https://docs.rs/jiff/0.2.37/jiff/)
- [Jiff platform and time-zone behavior](https://docs.rs/jiff/0.2.37/jiff/_documentation/platform/index.html)
