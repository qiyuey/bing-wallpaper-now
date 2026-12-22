# Testing and release checks

Use Node.js 26+, npm 12+ and Rust 1.94+. Install Chromium once for both
browser test suites.

```bash
npm ci
npm run test:browser:install
npm run check
```

On Linux CI, install browser system dependencies too.

```bash
npm exec -- playwright install --with-deps chromium
```

## Test environments

`npm run test:frontend` runs both Vitest projects and enforces their combined
V8 coverage thresholds. `npm test` and `npm run check` also include both projects.

- `unit`: jsdom tests for hooks, state, event handling, and component logic.
- `browser`: `src/**/*.browser.test.{ts,tsx}` tests running in headless Chromium
  through the Playwright provider, with the React Vite plugin and application CSS.

WallpaperGrid tests run in the browser. They use real element dimensions and
ResizeObserver to verify responsive columns, non-overlapping rows, and scrolling
through a virtualized collection. Only native Tauri APIs are mocked; image URLs
use an inline fixture, so these tests do not require Bing or the desktop app.

Browser tests have their own setup and render helper. Do not import the jsdom
setup or helper into browser tests: those replace browser globals and dimensions.

```bash
npm run test:browser
npm run test:frontend -- --project=unit --coverage.enabled=false
npm run test:e2e:web
```

The first two commands are focused runs without coverage enforcement. The full
frontend run enforces coverage across both projects. `npm test` runs Cargo and
Vitest. `npm run check` adds formatting, lint, TypeScript and web E2E checks.

## End-to-end tests

| Command | Environment | Coverage |
| --- | --- | --- |
| `npm run test:e2e:web` | Chromium, Vite, simulated Tauri IPC | Startup, refresh, retries, wallpaper application, notifications, settings, market changes, transfers and updates |
| `npm run test:e2e:visual` | macOS 27 arm64, Chromium | Gallery controls, loading, empty and error states, settings, preview and update dialogs |
| `npm run test:e2e:native` | macOS or Windows, Tauri WebView | Six launches, real IPC, tray menu handler, local HTTP, image decoding, on-disk migration and settings persistence |

### Browser flows

Playwright starts its own server on `127.0.0.1:15490`. Set `E2E_PORT` to change
the port. Run `npm run test:e2e:web:headed` to observe it. Mock data lives in
`tests/e2e/tauri-mock.ts`. Tests control the completion of pending commands and
events to verify failures and cancellation without changing the desktop.

Use `npm exec -- playwright show-report` to inspect the last run. CI uploads
`playwright-report/` and `test-results/e2e/` for seven days on failure.
The report includes traces, screenshots and videos for failed tests.

### Reviewing visual changes

Use the Chromium revision from the lockfile on macOS 27 arm64. Screenshots
cover representative combinations of English, Chinese, light and dark themes
at 520×580, 980×720 and 1280×800. The visual project uses UTC, reduced motion
and a fixed displayed version. More than 50 changed pixels fail the comparison.

The hosted `xcode-27` image renders Chinese glyph spacing and transparency
differently from a local Mac. The workflow selects reviewed variants in the
`xcode-27/` snapshot subfolder with `BWN_VISUAL_PROFILE=xcode-27`. Unaffected
views share the default reference. The pixel threshold is identical for both.

Review expected, actual and diff images before accepting a design change.
Normal runs never write baselines. Regenerate only the intended cases on the
reference platform, then review the changed PNG files under
`tests/e2e/visual.spec.ts-snapshots/` and rerun the comparison.

```bash
npm run test:e2e:visual:update -- --grep "gallery controls"
npm run test:e2e:visual
gh workflow run regression.yml -f visual_only=true
```

To review a change on the hosted runner, dispatch with `visual_only=true` and
`capture_visual=true`. This records the `visual-candidates` artifact without
committing anything. Review the affected PNGs, include only approved references,
then run again with capture disabled to verify the comparisons.

### Native regression

The native script builds the production frontend and a debug Tauri executable
in `src-tauri/target/native-e2e`. It requires a graphical desktop and the
platform WebView. On Windows use the
[WebView2 Runtime](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/distribution).
A dedicated bundle identifier, test feature and temporary working directory
isolate the store, runtime data and gallery. Release builds exclude the test
harness. The first three launches check image previews, the tray settings action and
the displayed directory. The last three use a gallery with overlapping markets.

1. Migrate a v5 gallery to v6, preserve both JPEG orientations and an unrelated
   file, and remove the old date-only names.
2. Reopen the gallery, verify unchanged bytes and modification times with zero
   HTTP requests, then switch directories via the application settings command.
3. Start in the empty directory, click Refresh and fetch the archive and JPEG
   from a loopback server. Preview a notification and confirm the original JPEG
   survives attachment handling and the previous gallery remains unchanged.
4. Start with two dates in both zh-CN and en-US. Hold the second HTTP response
   until the first old filename is gone. Verify that the pending original and
   the v6 index still exist while waiting.
5. Reopen the same gallery without downloads or file rewrites.
6. Run Repair from Settings twice. Verify the progress event, recovery counts,
   one shared image and two distinct images, then switch markets and check that
   both galleries render without further network requests.

The test intercepts notification delivery before any permission request.
On macOS it simulates the system moving the disposable attachment. It blocks
wallpaper writes and login-item changes. Actual notification banners, desktop
changes, Space switching, tray clicks and updater installation still require
manual platform checks. No installed app or real gallery is needed.

### Rust and live Bing tests

Default Cargo tests use local fixtures. They check corrupt indexes, v4/v5
migration, shared images, import/export round trips, concurrent downloads,
interrupted HTTP responses, invalid images and retry cleanup. Run the two
network tests separately in Bash when diagnosing an upstream change.

```bash
BING_TEST=1 cargo test --manifest-path src-tauri/Cargo.toml --locked -- --ignored
```

## Continuous integration

- Pull requests and pushes to `main` run web flows alongside frontend checks,
  macOS Rust tests and Windows compilation checks.
- By default, manual runs of `Desktop regression` include visual comparisons,
  live Bing checks, and native and offline Rust tests on macOS arm64, Windows
  x64 and Windows ARM64. Set `visual_only` to run just the visual checks.
- Release tags require web flows and the three native jobs before creating a
  GitHub release. Live Bing and visual jobs run separately. Before each upload,
  `scripts/verify-macos-bundle.sh` checks the signed app, DMG and updater archive.
  `scripts/verify-windows-bundle.ps1` reads MSI version and platform metadata.
  Both require a corresponding nonempty updater signature file. Signature
  verification by the installed updater remains a separate operation.

## Formatting

`npm run format` and `npm run format:check` use Oxfmt. `.oxfmtrc.json` retains
80-column formatting and disables automatic import and package field sorting.
Oxlint continues to handle linting, and markdownlint checks Markdown separately.

## Dependency overrides

The version-scoped overrides in `package.json` keep the current Markdown tooling
on patched transitive dependencies while upstream packages still pin older
versions.

- `markdownlint@0.42.2` pins RE2JS 2.9.1. Use 2.11.0 to retain the lookbehind
  matching fix.
- `micromark-extension-math@3.1.0` requires KaTeX 0.16.x. Keep 0.19.1 for
  the trust-restriction fix.

`markdownlint-cli@0.50.1` now accepts minimatch 11.0.9 and newer patches
directly. The repository's Markdown file selection and exclusions are checked
by `npm run lint:md`.

Revisit the remaining overrides when upgrading the parent packages. Do not
replace them with `--legacy-peer-deps`.
