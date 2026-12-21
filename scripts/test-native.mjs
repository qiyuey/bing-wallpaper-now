import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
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
import { setTimeout as delay } from "node:timers/promises";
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
const overlap = join(root, "Overlapping markets");
const dates = ["20250214", "20250213"];
function marketEntries(market) {
  return Object.fromEntries(
    dates.map((d) => [
      d,
      {
        ...photo,
        d,
        t: `${market} ${d}`,
        u: `/th?id=OHR.Overlap_${market.toUpperCase()}${d}`,
      },
    ]),
  );
}
const dualMarket = {
  ...legacy,
  mkt: { "zh-CN": marketEntries("zh-CN"), "en-US": marketEntries("en-US") },
};
const downloads = dates.map((d) => dualMarket.mkt["zh-CN"][d].u + "_UHD.jpg");
const repairs = dates.map((d) => dualMarket.mkt["en-US"][d].u + "_UHD.jpg");
const images = new Map([
  [landscapeURL, "20250214.jpg"],
  [portraitURL, "20250214r.jpg"],
  [downloads[0], "20250214.jpg"],
  [downloads[1], "20250213.jpg"],
  [repairs[0], "20250214.jpg"], // Same bytes in both markets.
  [repairs[1], "US-only.jpg"],
]);
const secondRequest = Promise.withResolvers();
const server = createServer((request, response) => {
  const firstRequest = !requests.includes(request.url);
  requests.push(request.url);
  const image = images.get(request.url);
  if (image) {
    response.setHeader("Content-Type", "image/jpeg");
    if (request.url === downloads[1] && firstRequest) {
      secondRequest.resolve(response);
    } else {
      response.end(readFileSync(join(root, image)));
    }
  } else if (request.url === archiveURL) {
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

function snapshot(directory, names) {
  return names.map((name) => [
    name,
    statSync(join(directory, name), { bigint: true }).mtimeNs,
  ]);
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
  return snapshot(gallery, names);
}

function writeSettings(directory, market) {
  writeFileSync(
    join(root, "settings.json"),
    JSON.stringify({
      app_settings: {
        auto_update: false,
        launch_at_startup: false,
        save_directory: directory,
        language: "en-US",
        mkt: market,
      },
    }),
  );
}

function verifyOverlap(stage) {
  const { shared_images: aliases = {}, ...metadata } = JSON.parse(
    readFileSync(join(overlap, "index.json"), "utf8"),
  );
  assert.deepEqual(metadata, { ...dualMarket, version: 6 });

  // Pin the v6 names for these four URL bases, independently of the app.
  const zhFirst = "20250214_zh-CN_481a87cc16c75406.jpg";
  const usFirst = "20250214_en-US_d758bdd90421a3b4.jpg";
  const zhSecond = "20250213_zh-CN_481a8acc16c7591f.jpg";
  const usSecond = "20250213_en-US_d758bcd90421a201.jpg";
  const expected = [
    [aliases[zhFirst] ?? zhFirst, "20250214.jpg"],
    [stage === "pending" ? "20250213.jpg" : zhSecond, "20250213.jpg"],
  ];
  if (stage === "repaired") {
    // Either market may own the shared file, but only the identical pair can be merged.
    assert.deepEqual(Object.entries(aliases).flat().sort(), [usFirst, zhFirst]);
    expected.push([usSecond, "US-only.jpg"]);
  } else {
    assert.deepEqual(aliases, {});
  }

  const files = readdirSync(overlap).sort();
  assert.deepEqual(
    files,
    [...expected.map(([name]) => name), "index.json"].sort(),
  );
  for (const [name, original] of expected) {
    assert.deepEqual(
      readFileSync(join(overlap, name)),
      readFileSync(join(root, original)),
    );
  }
  return snapshot(overlap, files);
}

async function checkIncrementalMigration() {
  mkdirSync(overlap);
  writeSettings(overlap, "zh-CN");
  writeFileSync(join(overlap, "index.json"), JSON.stringify(dualMarket));
  for (const date of dates) {
    copyFileSync(join(root, date + ".jpg"), join(overlap, date + ".jpg"));
  }
  const start = requests.length;
  const running = launch("overlap");
  const response = await Promise.race([secondRequest.promise, running]);
  assert.ok(response, "Expected a second download for overlapping markets");
  try {
    // Keep the second response pending until the first old name has been removed.
    const old = join(overlap, dates[0] + ".jpg");
    const deadline = Date.now() + 5000;
    while (existsSync(old) && Date.now() < deadline) await delay(25);
    assert.ok(
      !existsSync(old),
      `First old name still present while the second download is pending: ${readdirSync(overlap)}`,
    );
    verifyOverlap("pending");
  } finally {
    response.end(readFileSync(join(root, dates[1] + ".jpg")));
    await running;
  }
  const migrated = verifyOverlap("migrated");
  await launch("overlap");
  assert.deepEqual(verifyOverlap("migrated"), migrated);
  assert.deepEqual(requests.slice(start), downloads);
}

try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  mkdirSync(gallery);
  mkdirSync(fresh);
  writeFileSync(join(gallery, "index.json"), JSON.stringify(legacy));
  writeFileSync(join(gallery, "family.jpg"), "unrelated");
  writeSettings(gallery, "en-US");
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
  await checkIncrementalMigration();
  const start = requests.length;
  await launch("repair");
  verifyOverlap("repaired");
  // The second Repair and both market switches must use the repaired local files.
  assert.deepEqual(requests.slice(start).sort(), [...repairs].sort());
  console.log(
    "Native E2E passed: migration, restart, tray settings, directory change, first download, preview, notification attachment, incremental cleanup and repeat repair across markets",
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
