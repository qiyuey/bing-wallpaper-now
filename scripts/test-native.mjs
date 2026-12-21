import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

assert(
  ["darwin", "win32"].includes(process.platform),
  "Native E2E requires macOS or Windows",
);
const target = resolve("src-tauri/target/native-e2e");
const config = readFileSync("src-tauri/tauri.e2e.conf.json", "utf8");
execFileSync(
  "cargo",
  [
    "build",
    "--locked",
    "--manifest-path",
    "src-tauri/Cargo.toml",
    "--target-dir",
    target,
    "--features",
    "native-e2e,tauri/custom-protocol",
    "--bin",
    "bing-wallpaper-now",
  ],
  {
    stdio: "inherit",
    env: {
      ...process.env,
      TAURI_CONFIG: config,
      CARGO_PROFILE_DEV_DEBUG: "0",
      CARGO_PROFILE_DEV_DEBUG_ASSERTIONS: "true",
    },
  },
);

const executable = join(
  target,
  "debug",
  process.platform === "win32"
    ? "bing-wallpaper-now.exe"
    : "bing-wallpaper-now",
);
const tempParent = realpathSync(tmpdir());
const root = mkdtempSync(join(tempParent, "bwn-native-"));
const gallery = join(root, "E2E 图库");
const legacy = {
  version: 5,
  last_updated: "2025-02-14T00:00:00Z",
  mkt: {
    "en-US": {
      20250214: {
        t: "Native E2E",
        c: "Fixture",
        l: "https://example.invalid/",
        d: "20250214",
        u: "/th?id=OHR.Native_EN-US1234567890",
      },
    },
  },
};

const fresh = join(root, "New gallery");
const requests = [];
const photo = legacy.mkt["en-US"]["20250214"];
const archiveURL = "/HPImageArchive.aspx?format=js&n=8&idx=0&mkt=en-US";
const landscapeURL = photo.u + "_UHD.jpg";
const portraitURL = photo.u + "_1080x1920.jpg";
const server = createServer((request, response) => {
  requests.push(request.url);
  if (request.url === archiveURL) {
    response.setHeader("Content-Type", "application/json");
    response.end(
      JSON.stringify({
        images: [
          {
            url: landscapeURL,
            urlbase: photo.u,
            title: photo.t,
            copyright: photo.c,
            copyrightlink: photo.l + "?mkt=en-us",
            startdate: "20250213",
            enddate: photo.d,
          },
        ],
      }),
    );
  } else if (request.url === landscapeURL || request.url === portraitURL) {
    response.setHeader("Content-Type", "image/jpeg");
    response.end(
      readFileSync(
        join(
          root,
          request.url === landscapeURL ? "20250214.jpg" : "20250214r.jpg",
        ),
      ),
    );
  } else {
    response.writeHead(404).end();
  }
});

async function launch(phase) {
  const { stdout } = await promisify(execFile)(executable, [], {
    cwd: root,
    encoding: "utf8",
    timeout: 40000,
    killSignal: "SIGKILL",
    env: {
      ...process.env,
      TEMP: tempParent,
      TMP: tempParent,
      TMPDIR: tempParent,
      HOME: root,
      CFFIXED_USER_HOME: root,
      WEBVIEW2_USER_DATA_FOLDER: join(root, "WebView2"),
      BWN_NATIVE_E2E: phase,
      BWN_NATIVE_E2E_PORT: String(server.address().port),
    },
  });
  assert.match(stdout, /BWN_NATIVE_E2E_OK/);
}

function verifyGallery() {
  const names = readdirSync(gallery).sort();
  const landscape = names.find((name) =>
    /^20250214_en-US_[0-9a-f]{16}\.jpg$/.test(name),
  );
  assert(landscape, `Missing market-specific JPEG in ${names}`);
  const portrait = landscape.replace(".jpg", "r.jpg");
  assert.deepEqual(names, [landscape, portrait, "family.jpg", "index.json"]);
  assert.deepEqual(
    JSON.parse(readFileSync(join(gallery, "index.json"), "utf8")),
    { ...legacy, version: 6 },
  );
  assert.deepEqual(
    readFileSync(join(gallery, landscape)),
    readFileSync(join(root, "20250214.jpg")),
  );
  assert.deepEqual(
    readFileSync(join(gallery, portrait)),
    readFileSync(join(root, "20250214r.jpg")),
  );
  assert.equal(readFileSync(join(gallery, "family.jpg"), "utf8"), "unrelated");
  return names.map((name) => [
    name,
    statSync(join(gallery, name), { bigint: true }).mtimeNs,
  ]);
}

try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  mkdirSync(gallery);
  mkdirSync(fresh);
  writeFileSync(join(gallery, "index.json"), JSON.stringify(legacy));
  writeFileSync(join(gallery, "family.jpg"), "unrelated");
  writeFileSync(
    join(root, "settings.json"),
    JSON.stringify({
      app_settings: {
        auto_update: false,
        launch_at_startup: false,
        save_directory: gallery,
        language: "en-US",
        mkt: "en-US",
      },
    }),
  );
  await launch("seed");
  const first = verifyGallery();
  await launch("reopen");
  assert.deepEqual(
    verifyGallery(),
    first,
    "Restart must not rewrite the migrated gallery",
  );
  assert.deepEqual(requests, [], "Local migration and restart must be offline");
  assert.equal(
    JSON.parse(readFileSync(join(root, "settings.json"), "utf8")).app_settings
      .save_directory,
    fresh,
  );
  await launch("fresh");
  // A physical portrait display also triggers an optional portrait download.
  assert.deepEqual(
    requests.filter((url) => url !== portraitURL),
    [archiveURL, landscapeURL],
  );
  assert.ok(requests.filter((url) => url === portraitURL).length <= 1);
  const original = readFileSync(join(root, "20250214.jpg"));
  assert.deepEqual(readFileSync(join(root, "notification.jpg")), original);
  const name = readdirSync(gallery).find((file) =>
    /^20250214_en-US_[0-9a-f]{16}\.jpg$/.test(file),
  );
  assert.ok(name);
  assert.deepEqual(readFileSync(join(fresh, name)), original);
  assert.equal(
    JSON.parse(readFileSync(join(fresh, "index.json"), "utf8")).version,
    6,
  );
  assert.deepEqual(
    verifyGallery(),
    first,
    "Refresh changed the previous gallery",
  );
  console.log(
    "Native E2E passed: migration, restart, tray settings, directory change, first download, preview and notification attachment",
  );
} finally {
  server.close();
  server.closeAllConnections();
  rmSync(root, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 100,
  });
}
