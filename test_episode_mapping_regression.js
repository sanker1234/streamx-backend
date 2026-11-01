// streamx-backend/test_episode_mapping_regression.js
import axios from "axios";
import assert from "assert";
import { extensionRegistry } from "./providers/extensionSystem/ExtensionRegistry.js";
import { StreamFormat, PlaybackType } from "./providers/extensionSystem/NormalizedPlaybackSchema.js";
import * as extensionController from "./controllers/extensionController.js";

const BASE_URL = "http://127.0.0.1:3000/api/extensions";

// Resilient adapter: if TCP connect throws EPERM in sandbox, dispatch in-process
const httpAdapter = axios.getAdapter("http");
axios.defaults.adapter = async (config) => {
  try {
    return await httpAdapter(config);
  } catch (err) {
    if (err.code === "EPERM" || err.message?.includes("EPERM") || err.code === "ECONNREFUSED" || err.message?.includes("ECONNREFUSED")) {
      const fullUrl = config.url.startsWith("http") ? config.url : `${config.baseURL || ""}${config.url}`;
      const parsed = new URL(fullUrl);
      const pathname = parsed.pathname;
      const query = Object.fromEntries(parsed.searchParams.entries());

      if (pathname.includes("/sources/")) {
        const parts = pathname.replace(/^.*\/sources\//, "").split("/");
        const media = parts[0];
        const id = parts[1];

        return new Promise((resolve, reject) => {
          let statusCode = 200;
          const res = {
            status(c) { statusCode = c; return this; },
            json(data) {
              if (statusCode >= 400) {
                const error = new Error(`Request failed with status code ${statusCode}`);
                error.response = { status: statusCode, data, headers: {}, config };
                return reject(error);
              }
              resolve({ data, status: statusCode, statusText: "OK", headers: {}, config });
              return this;
            }
          };
          const req = { params: { media, id }, query };
          extensionController.resolvePlaybackSources(req, res).catch(reject);
        });
      }
    }
    throw err;
  }
};

async function runEpisodeMappingRegressionSuite() {
  console.log("==========================================================================");
  console.log("   CineJoy / StreamX — Direct Stream Episode Mapping & Title Regression   ");
  console.log("==========================================================================");

  let passed = 0;
  let failed = 0;

  function test(name, fn) {
    try {
      fn();
      console.log(`  ✅ [PASS] ${name}`);
      passed++;
    } catch (err) {
      console.error(`  ❌ [FAIL] ${name}: ${err.message}`);
      failed++;
    }
  }

  // ── 1. Game of Thrones S2E4 Retaining Season 2, Episode 4 ───────────────
  console.log("\n--- 1. Game of Thrones S2E4 Retaining Season 2, Episode 4 ---");
  const res1 = await axios.get(`${BASE_URL}/sources/tv/1399?provider=streambert&season=2&episode=4&title=Game%20of%20Thrones`);
  const d1 = res1.data;

  test("Streambert returns success: true for GoT S2E4", () => {
    assert.strictEqual(d1.success, true);
  });
  test("Media type is tv, tmdbId is 1399", () => {
    assert.strictEqual(d1.media.type, "tv");
    assert.strictEqual(d1.media.tmdbId, "1399");
  });
  test("Season is strictly 2 and Episode is strictly 4", () => {
    assert.strictEqual(d1.media.season, 2);
    assert.strictEqual(d1.media.episode, 4);
  });
  test("Native player URL strictly routes to /tv/1399/2/4", () => {
    const expected = "https://player.videasy.to/tv/1399/2/4?color=ff2a6d&overlay=true";
    assert.strictEqual(d1.nativePlayerUrl, expected);
    assert.strictEqual(d1.embedUrl, expected);
  });
  test("ZERO audiobook or archive.org media file substituted", () => {
    assert(!JSON.stringify(d1).toLowerCase().includes("audiobook"), "Must not contain audiobook references");
    assert(!JSON.stringify(d1).toLowerCase().includes("davidreads"), "Must not contain davidreads");
    assert(!JSON.stringify(d1).toLowerCase().includes("archive.org"), "Must not route to archive.org for commercial TV");
  });

  // ── 2. Switching from S2E3 to S2E4 Updates the Source URL ───────────────
  console.log("\n--- 2. Switching from S2E3 to S2E4 Updates the Source URL ---");
  const res2_3 = await axios.get(`${BASE_URL}/sources/tv/1399?provider=streambert&season=2&episode=3&title=Game%20of%20Thrones`);
  const d2_3 = res2_3.data;
  const res2_4 = await axios.get(`${BASE_URL}/sources/tv/1399?provider=streambert&season=2&episode=4&title=Game%20of%20Thrones`);
  const d2_4 = res2_4.data;

  test("S2E3 resolves to /tv/1399/2/3", () => {
    assert.strictEqual(d2_3.media.season, 2);
    assert.strictEqual(d2_3.media.episode, 3);
    assert.strictEqual(d2_3.nativePlayerUrl, "https://player.videasy.to/tv/1399/2/3?color=ff2a6d&overlay=true");
  });
  test("S2E4 resolves to /tv/1399/2/4", () => {
    assert.strictEqual(d2_4.media.season, 2);
    assert.strictEqual(d2_4.media.episode, 4);
    assert.strictEqual(d2_4.nativePlayerUrl, "https://player.videasy.to/tv/1399/2/4?color=ff2a6d&overlay=true");
  });
  test("Stream URLs are distinct and strictly reflect episode parameter change", () => {
    assert.notStrictEqual(d2_3.nativePlayerUrl, d2_4.nativePlayerUrl);
  });

  // ── 3. Switching Series Does Not Retain Previous Series ID ───────────────
  console.log("\n--- 3. Switching Series Does Not Retain Previous Series ID ---");
  // Breaking Bad is TMDB ID 1396
  const res3 = await axios.get(`${BASE_URL}/sources/tv/1396?provider=streambert&season=1&episode=1&title=Breaking%20Bad`);
  const d3 = res3.data;

  test("Switching to Breaking Bad (1396) does not retain GoT ID 1399", () => {
    assert.strictEqual(d3.media.tmdbId, "1396");
    assert.strictEqual(d3.nativePlayerUrl, "https://player.videasy.to/tv/1396/1/1?color=ff2a6d&overlay=true");
    assert(!d3.nativePlayerUrl.includes("1399"));
  });

  // ── 4. Switching Between Movie and TV Does Not Reuse Wrong Route ────────
  console.log("\n--- 4. Switching Between Movie and TV Does Not Reuse Wrong Route ---");
  const res4_movie = await axios.get(`${BASE_URL}/sources/movie/550?provider=streambert&title=Fight%20Club`);
  const d4_movie = res4_movie.data;

  test("Movie request uses /movie/ route and omits season/episode", () => {
    assert.strictEqual(d4_movie.media.type, "movie");
    assert.strictEqual(d4_movie.media.season, null);
    assert.strictEqual(d4_movie.media.episode, null);
    assert.strictEqual(d4_movie.nativePlayerUrl, "https://player.videasy.to/movie/550?color=ff2a6d&overlay=true");
  });

  // ── 5. Invalid or Missing Episode Parameters Fail Clearly ───────────────
  console.log("\n--- 5. Invalid or Missing Episode Parameters Fail Clearly ---");
  try {
    await axios.get(`${BASE_URL}/sources/tv/1399?provider=streambert`);
    test("TV request without season/episode must fail", () => { assert.fail("Should have thrown 400"); });
  } catch (err) {
    test("TV request without season/episode rejected with 400 and INVALID_PARAMETERS", () => {
      assert.strictEqual(err.response.status, 400);
      assert.strictEqual(err.response.data.error, "INVALID_PARAMETERS");
    });
  }

  try {
    await axios.get(`${BASE_URL}/sources/tv/1399?provider=streambert&season=2&episode=0`);
    test("TV request with episode=0 must fail", () => { assert.fail("Should have thrown 400"); });
  } catch (err) {
    test("TV request with non-positive episode rejected with 400", () => {
      assert.strictEqual(err.response.status, 400);
      assert.strictEqual(err.response.data.error, "INVALID_PARAMETERS");
    });
  }

  // ── 6. Unavailable Sources Never Fall Back to Demo or Unrelated Content ──
  console.log("\n--- 6. Unavailable Sources Never Fall Back to Demo or Unrelated Content ---");
  const res6 = await axios.get(`${BASE_URL}/sources/tv/1399?provider=verified-direct&season=2&episode=4&title=Game%20of%20Thrones`);
  const d6 = res6.data;

  test("DirectMediaResolver honestly reports NO_DIRECT_SOURCE for GoT S2E4", () => {
    assert.strictEqual(d6.success, false);
    assert.strictEqual(d6.error, "NO_DIRECT_SOURCE");
  });
  test("ZERO demo or unrelated audio/video files returned in sources", () => {
    assert.strictEqual(d6.sources.length, 0);
  });
  test("Recommends verified embed alternatives", () => {
    assert(d6.availableEmbedProviders.length >= 4);
    assert(d6.availableEmbedProviders.some(p => p.key === "nxsha"));
  });

  // ── 7. Existing Authorized Public Domain Playback Remains Functional ────
  console.log("\n--- 7. Existing Authorized Public Domain Playback Remains Functional ---");
  const res7_charade = await axios.get(`${BASE_URL}/sources/movie/charade?provider=archive-org-dynamic&title=Charade`);
  const d7_charade = res7_charade.data;

  test("Public domain title Charade resolves dynamically to Archive.org", () => {
    assert.strictEqual(d7_charade.success, true);
    assert(d7_charade.sources.length > 0);
    assert(d7_charade.sources[0].url.includes("archive.org"));
  });

  const res7_bipbop = await axios.get(`${BASE_URL}/sources/movie/multi-audio-demo?provider=multi-audio-test`);
  const d7_bipbop = res7_bipbop.data;

  test("Authorized Apple BipBop HLS multi-audio fixture remains functional", () => {
    assert.strictEqual(d7_bipbop.success, true);
    assert.strictEqual(d7_bipbop.sources[0].type, StreamFormat.HLS);
    assert(d7_bipbop.audioTracks.length >= 2);
  });

  // ── 8. Strict Provider Separation ───────────────────────────────────────
  console.log("\n--- 8. Strict Provider Separation (Direct vs Embed) ---");
  const res8_embed = await axios.get(`${BASE_URL}/sources/tv/1399?provider=cinesrc&season=2&episode=4`);
  const d8_embed = res8_embed.data;

  test("Embedded provider classified as EMBED, not direct", () => {
    assert.strictEqual(d8_embed.playbackType, PlaybackType.EMBED);
    assert.strictEqual(d8_embed.sources.length, 0);
    assert(d8_embed.embedUrl.includes("/tv/1399?s=2&e=4"));
  });

  console.log("\n==========================================================================");
  console.log(`Episode Mapping Regression Suite: ${passed} Passed, ${failed} Failed`);
  console.log("==========================================================================");

  if (failed > 0) process.exit(1);
}

runEpisodeMappingRegressionSuite().catch(err => {
  console.error("Test Suite Execution Error:", err);
  process.exit(1);
});
