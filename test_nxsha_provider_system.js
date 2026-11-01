// streamx-backend/test_nxsha_provider_system.js
import assert from "node:assert/strict";
import { extensionRegistry } from "./providers/extensionSystem/ExtensionRegistry.js";
import { PlaybackType } from "./providers/extensionSystem/NormalizedPlaybackSchema.js";
import * as extensionController from "./controllers/extensionController.js";

let passed = 0;
let total = 0;

function test(name, fn) {
  total++;
  try {
    fn();
    console.log(`  ✔ [PASS] ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ❌ [FAIL] ${name}: ${err.message}`);
    throw err;
  }
}

async function asyncTest(name, fn) {
  total++;
  try {
    await fn();
    console.log(`  ✔ [PASS] ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ❌ [FAIL] ${name}: ${err.message}`);
    throw err;
  }
}

console.log("==========================================================================");
console.log("   CineJoy / StreamX — Sole Provider Reality Suite: NXsha Only            ");
console.log("==========================================================================\n");

console.log("--- 1. Registry Architecture & Single Provider Contract ---");
test("Registry contains EXACTLY ONE registered provider: nxsha", () => {
  const list = extensionRegistry.list();
  assert.equal(list.length, 1, `Expected exactly 1 registered provider, found ${list.length}`);
  assert.equal(list[0].id, "nxsha");
  assert.equal(list[0].name, "NXsha");
});

test("Self-hosted, Nano, and obsolete providers are completely purged from registry", () => {
  const purgedList = [
    "self-hosted", "nano", "vidsrc", "vidsrc-to", "vidsrc-pm", "vidlink",
    "2embed", "twoembed", "cinesrc", "vidcore", "primesrc", "zoryvax",
    "nontongo", "smashystream", "streambert", "videasy", "movie-scraper",
    "cinepro-direct", "anyembed-direct", "custom-scraper", "language-files"
  ];
  for (const id of purgedList) {
    const ext = extensionRegistry.get(id);
    // get(id) falls back to default 'nxsha', but direct lookup in map should not contain id
    assert.equal(extensionRegistry.extensions.get(id), undefined, `Provider '${id}' must NOT be in extensions map`);
  }
});

console.log("\n--- 2. NXsha Embed URL Generation & Parameter Adherence ---");
await asyncTest("NXsha movie embed resolution succeeds with required parameters", async () => {
  const res = await extensionRegistry.resolvePlaybackWithFallback("nxsha", "550", { mediaType: "movie" });
  assert.equal(res.success, true);
  assert.equal(res.providerId, "nxsha");
  assert.equal(res.playbackType, PlaybackType.EMBED);
  assert.ok(res.data.embedUrl.startsWith("https://web.nxsha.app/embed/movie/550"));
  assert.ok(res.data.embedUrl.includes("disable_app_ad=true"), "Must include disable_app_ad=true");
  assert.ok(res.data.embedUrl.includes("color=%23EBEAE6"), "Must include color=%23EBEAE6");
});

await asyncTest("NXsha TV show episode embed includes season and episode", async () => {
  const res = await extensionRegistry.resolvePlaybackWithFallback("nxsha", "1399", {
    mediaType: "tv",
    season: 2,
    episode: 4
  });
  assert.equal(res.success, true);
  assert.ok(res.data.embedUrl.startsWith("https://web.nxsha.app/embed/tv/1399/2/4"));
  assert.ok(res.data.embedUrl.includes("disable_app_ad=true"));
  assert.ok(res.data.embedUrl.includes("color=%23EBEAE6"));
});

console.log("\n--- 3. ISO 639-1 Language Code Normalization ---");
await asyncTest("Full-word language string 'Telugu' is normalized to ISO 639-1 'te'", async () => {
  const res = await extensionRegistry.resolvePlaybackWithFallback("nxsha", "579974", {
    mediaType: "movie",
    lang: "Telugu"
  });
  assert.ok(res.data.embedUrl.includes("lang=te"), `Expected 'lang=te' in URL, got: ${res.data.embedUrl}`);
  assert.ok(!res.data.embedUrl.includes("lang=Telugu"), "Must never pass full word 'Telugu' to NXsha");
});

await asyncTest("Full-word language string 'Hindi' is normalized to ISO 639-1 'hi'", async () => {
  const res = await extensionRegistry.resolvePlaybackWithFallback("nxsha", "579974", {
    mediaType: "movie",
    lang: "Hindi"
  });
  assert.ok(res.data.embedUrl.includes("lang=hi"), `Expected 'lang=hi' in URL, got: ${res.data.embedUrl}`);
});

console.log("\n--- 4. Server Node Selection ---");
await asyncTest("Valid server node parameter is appended to embed URL", async () => {
  const res = await extensionRegistry.resolvePlaybackWithFallback("nxsha", "550", {
    mediaType: "movie",
    server: "MbPly-[Multi-Lang]"
  });
  assert.ok(res.data.embedUrl.includes("server=MbPly-%5BMulti-Lang%5D") || res.data.embedUrl.includes("server=MbPly-[Multi-Lang]"));
});

console.log("\n--- 5. Health Check ---");
await asyncTest("NXsha health check reports OK", async () => {
  const health = await extensionRegistry.runAllHealthChecks();
  assert.equal(health["nxsha"]?.ok, true);
});

console.log("\n--- 6. API Controller Integration ---");
await asyncTest("Extension controller dispatches movie request cleanly", async () => {
  let responseData = null;
  const req = {
    params: { media: "movie", id: "550" },
    query: { provider: "nxsha" }
  };
  const res = {
    status(c) { return this; },
    json(data) { responseData = data; return this; }
  };
  await extensionController.resolvePlaybackSources(req, res);
  assert.ok(responseData !== null);
  assert.equal(responseData.success, true);
  assert.equal(responseData.provider, "nxsha");
  assert.ok(responseData.embedUrl.startsWith("https://web.nxsha.app/embed/movie/550"));
});

console.log(`\n==========================================================================`);
console.log(`   All ${passed}/${total} NXsha Sole Provider Tests Passed Successfully! `);
console.log(`==========================================================================\n`);

