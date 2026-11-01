// streamx-backend/test_movie_scraper_engine.js
//
// Unit tests for the movie-scraper Direct Stream engine adapter
// (providers/streamEngine/MovieScraperEngine.js) using the
// _setUpstreamCallerOverride mock hook. All responses here are MOCKS —
// they follow the schema captured from the live upstream (verified
// 2026-10) but do not prove real streaming. Real-network verification is
// documented separately in the acceptance report.
//
// Also covers registry-level behavior: preferred-authoritative resolution
// (no silent substitution by the legacy direct resolvers), honest failure
// shaping, and that direct resolvers are excluded from the automatic
// fallback chain.

import assert from "node:assert";
import { extensionRegistry } from "./providers/extensionSystem/ExtensionRegistry.js";
import {
  movieScraperEngineResolver as engine,
  _setUpstreamCallerOverride,
} from "./providers/streamEngine/MovieScraperEngine.js";
import { ExtensionError } from "./providers/extensionSystem/ExtensionContract.js";
import { PlaybackType, StreamFormat } from "./providers/extensionSystem/NormalizedPlaybackSchema.js";

let passed = 0;
let failed = 0;
const failures = [];

function ok(condition, label) {
  if (condition) {
    passed++;
    console.log(`  ✅ PASS: ${label}`);
  } else {
    failed++;
    failures.push(label);
    console.log(`  ❌ FAIL: ${label}`);
  }
}

// ── Fixtures (schema captured live from vidlink vault, sign params stubbed) ──
function signedMediaUrl(file) {
  return `https://bcdn.hakunaymatata.com/resource/h265/${file}.mp4?sign=fixturesign&t=0000000000`;
}
function captionUrl(name) {
  return `https://cacdn.hakunaymatata.com/subtitle/${name}.srt?Policy=fixture`;
}
function qualityEntry(file, { se = 0, ep = 0, type = "mp4", codecName = "hevc" } = {}) {
  return {
    type,
    url: signedMediaUrl(file),
    codecName,
    size: "500000000",
    resourceId: `res-${file}`,
    linkType: 2,
    se,
    ep,
    headers: {},
    requiresProxy: true,
  };
}
function moviePayload({ extraQualities = {} } = {}) {
  return {
    sourceId: "mwVault",
    stream: {
      id: "primary",
      type: "file",
      qualities: {
        "360": qualityEntry("fight-360", { se: 0, ep: 0 }),
        "480": qualityEntry("fight-480", { se: 0, ep: 0 }),
        "720": qualityEntry("fight-720", { se: 0, ep: 0 }),
        ...extraQualities,
      },
      captions: [
        { id: "c1", url: captionUrl("fight-en"), language: "English", type: "srt" },
        { id: "c2", url: captionUrl("fight-de"), language: "Deutsch", type: "srt" },
      ],
      flags: ["cors-allowed"],
      TTL: 3600,
      deliveryType: "file",
    },
  };
}
function tvPayload(se, ep) {
  const payload = moviePayload();
  for (const q of Object.values(payload.stream.qualities)) {
    q.se = se;
    q.ep = ep;
  }
  return payload;
}

async function scenario(name, fn) {
  console.log(`\n${name}`);
  _setUpstreamCallerOverride(null);
  try {
    await fn();
  } catch (err) {
    failed++;
    failures.push(`${name} (unexpected throw: ${err.message})`);
    console.log(`  ❌ FAIL: unexpected error — ${err.message}`);
  }
}

// ══════════════════════════════════════════════════════════════════════════
console.log("=== CineJoy / StreamX — movie-scraper Engine Adapter Test Suite ===");
console.log("(mocked upstream responses; not proof of real streaming)\n");

// ── 1. Valid movie identifier → multi-quality direct MP4 sources ─────────
await scenario("1. Valid movie (550) resolves direct MP4 sources", async () => {
  _setUpstreamCallerOverride(() => moviePayload());
  const res = await engine.resolveSources("550", { mediaType: "movie", title: "Fight Club" });
  ok(res.success === true, "Resolution succeeds for valid movie id");
  ok(res.playbackType === PlaybackType.DIRECT, "Classified as DIRECT playback");
  ok(res.provider === "movie-scraper", "Provider is movie-scraper");
  ok(res.media.tmdbId === "550" && res.media.type === "movie", "Movie identity preserved (id 550, type movie)");
  ok(Array.isArray(res.sources) && res.sources.length === 3, "Three quality renditions returned");
  ok(res.sources.every(s => s.type === StreamFormat.MP4), "All sources are direct MP4");
  ok(res.sources[0].quality === "720p" && res.sources[2].quality === "360p", "Sources sorted highest quality first (720p > 360p)");
  ok(res.sources.every(s => s.url.startsWith("https://bcdn.hakunaymatata.com/")), "Source URLs are the media CDN signed files");
  ok(res.embedUrl === null && !res.nativePlayerUrl, "No embed/iframe URL misinterpreted as direct media");
  ok(res.subtitles.length === 2 && res.subtitles[0].src.endsWith(".srt?Policy=fixture"), "Captions normalised with language labels");
  ok(typeof res.sources[0].expiresAt === "string" && new Date(res.sources[0].expiresAt).getTime() > Date.now(), "Source URLs carry a future expiry timestamp (TTL metadata)");
});

// ── 2. Invalid / missing movie identifier ─────────────────────────────────
await scenario("2. Invalid movie identifier fails honestly", async () => {
  _setUpstreamCallerOverride(() => moviePayload());
  await assert.rejects(
    engine.resolveSources("", { mediaType: "movie" }),
    /INVALID_PARAMETERS/,
    "Missing id rejected with INVALID_PARAMETERS"
  );
  ok(true, "Missing id rejected with INVALID_PARAMETERS");
});

// ── 3. Content identity: movie must not receive episode-marked files ──────
await scenario("3. Movie request rejects episode-marked upstream files", async () => {
  _setUpstreamCallerOverride(() => moviePayload({ extraQualities: {} }));
  // Corrupt identity: upstream marks all files as S1E1 while a movie was requested
  const bad = moviePayload();
  for (const q of Object.values(bad.stream.qualities)) { q.se = 1; q.ep = 1; }
  _setUpstreamCallerOverride(() => bad);
  await assert.rejects(
    engine.resolveSources("550", { mediaType: "movie" }),
    /CONTENT_IDENTITY_MISMATCH/,
    "Episode-marked file for movie request triggers CONTENT_IDENTITY_MISMATCH"
  );
  ok(true, "Episode-marked file for movie request triggers CONTENT_IDENTITY_MISMATCH");
});

// ── 4. TV episode: identity verified & echoed ─────────────────────────────
await scenario("4. TV episode (S1E1) resolves with verified identity", async () => {
  _setUpstreamCallerOverride((_id, mediaType, season, episode) => tvPayload(season, episode));
  const res = await engine.resolveSources("1396", { mediaType: "tv", season: 1, episode: 1, title: "Breaking Bad" });
  ok(res.success === true, "TV S1E1 resolves successfully");
  ok(res.media.season === 1 && res.media.episode === 1, "Season/episode echoed exactly as requested (S1 E1)");
  ok(res.sources.length === 3, "TV episode sources returned");
  ok(res.playbackType === PlaybackType.DIRECT, "TV playback classified DIRECT");
});

// ── 5. TV identity mismatch is release-blocking ───────────────────────────
await scenario("5. TV identity mismatch (upstream returns wrong episode)", async () => {
  // Requested S1E5, upstream answers with S1E2 files (e.g. stale/rotated vault)
  _setUpstreamCallerOverride(() => tvPayload(1, 2));
  await assert.rejects(
    engine.resolveSources("1396", { mediaType: "tv", season: 1, episode: 5 }),
    /CONTENT_IDENTITY_MISMATCH/,
    "Wrong-episode files trigger CONTENT_IDENTITY_MISMATCH"
  );
  ok(true, "Wrong-episode files trigger CONTENT_IDENTITY_MISMATCH");
});

// ── 6. TV without season/episode ──────────────────────────────────────────
await scenario("6. TV requests without season/episode rejected", async () => {
  _setUpstreamCallerOverride(() => tvPayload(1, 1));
  await assert.rejects(
    engine.resolveSources("1396", { mediaType: "tv" }),
    /INVALID_PARAMETERS/,
    "Missing season/episode rejected"
  );
  ok(true, "Missing season/episode rejected with INVALID_PARAMETERS");
});

// ── 7. Unsupported media types are honest (anime), never movie-substituted ─
await scenario("7. Unsupported media type (anime) reports CLEARLY", async () => {
  _setUpstreamCallerOverride(() => moviePayload());
  await assert.rejects(
    engine.resolveSources("16498", { mediaType: "anime" }),
    /UNSUPPORTED_MEDIA_TYPE/,
    "Anime rejected with UNSUPPORTED_MEDIA_TYPE rather than silently resolving as a movie"
  );
  ok(true, "Anime rejected with UNSUPPORTED_MEDIA_TYPE (no movie substitution)");
});

// ── 8. Nonexistent title → honest NO_DIRECT_SOURCE failure (never demo) ───
await scenario("8. Nonexistent content upstream produces honest NO_DIRECT_SOURCE", async () => {
  // Verified upstream behavior for unknown episode (e.g. S9:E99): body is null → no stream
  _setUpstreamCallerOverride(() => null);
  const res = await engine.resolveSources("1396", { mediaType: "tv", season: 9, episode: 99 });
  ok(res.success === false, "Nonexistent episode reports success: false");
  ok(res.error === "NO_DIRECT_SOURCE", "Failure code is NO_DIRECT_SOURCE");
  ok(res.sources.length === 0 && res.subtitles.length === 0, "No sources/subtitles substituted on failure");
  ok(Array.isArray(res.availableEmbedProviders) && res.availableEmbedProviders.length > 0, "Embed-partner suggestions included for the honest-failure card");
});
await scenario("8b. Empty-stream payload (malformed body) also fails honestly", async () => {
  _setUpstreamCallerOverride(() => ({ sourceId: "mwVault", unrelated: true }));
  const res = await engine.resolveSources("550", { mediaType: "movie" });
  ok(res.success === false && res.error === "NO_DIRECT_SOURCE", "Empty stream object → NO_DIRECT_SOURCE");
});

// ── 9. Malformed upstream response ────────────────────────────────────────
await scenario("9. Malformed upstream response (no qualities/playlist)", async () => {
  _setUpstreamCallerOverride(() => ({ sourceId: "mwVault", stream: { id: "primary", qualities: {} } }));
  await assert.rejects(
    engine.resolveSources("550", { mediaType: "movie" }),
    /ENGINE_MALFORMED_RESPONSE/,
    "Empty qualities map triggers ENGINE_MALFORMED_RESPONSE"
  );
  ok(true, "Empty qualities map triggers ENGINE_MALFORMED_RESPONSE");
});
await scenario("9b. Malformed entries keep well-known qualities filtering", async () => {
  _setUpstreamCallerOverride(() => moviePayload({ extraQualities: { "999": qualityEntry("mystery"), "bogus": { url: null } } }));
  const res = await engine.resolveSources("550", { mediaType: "movie" });
  ok(res.success === true && res.sources.length === 3, "Unknown/broken quality keys skipped; well-known ones kept");
});

// ── 10. Upstream failure / timeout propagation ────────────────────────────
await scenario("10. Upstream errors propagate as clear failures", async () => {
  _setUpstreamCallerOverride(() => { throw new ExtensionError("UPSTREAM_ERROR", "vault API down"); });
  await assert.rejects(
    engine.resolveSources("550", { mediaType: "movie" }),
    /UPSTREAM_ERROR/,
    "Upstream error surfaces with its code"
  );
  ok(true, "Upstream error surfaces with its code");
});

// ── 11. Third-party iframe URLs are NOT treated as direct media ───────────
await scenario("11. Third-party player page URL is rejected as direct media", async () => {
  const iframePayload = moviePayload();
  for (const q of Object.values(iframePayload.stream.qualities)) {
    q.url = "https://vidlink.pro/tv/1396/1/1"; // player page, not a media file
  }
  _setUpstreamCallerOverride(() => iframePayload);
  await assert.rejects(
    engine.resolveSources("1396", { mediaType: "tv", season: 1, episode: 1 }),
    /UNSUPPORTED_SOURCE_FORMAT/,
    "Player-page URLs detected as non-media and refused"
  );
  ok(true, "Player-page URLs refused with UNSUPPORTED_SOURCE_FORMAT");
});

// ── 12. Unsafe external URLs rejected (SSRF defense via shared schema) ────
await scenario("12. Unsafe / private URLs rejected", async () => {
  const evil = moviePayload();
  evil.stream.qualities["720"].url = "file:///path/fake.mp4";
  _setUpstreamCallerOverride(() => evil);
  await assert.rejects(
    engine.resolveSources("550", { mediaType: "movie" }),
    /DISALLOWED_PROTOCOL/,
    "file:// protocol URLs rejected"
  );
  ok(true, "file:// protocol URLs rejected");

  const evil2 = moviePayload();
  evil2.stream.qualities["720"].url = "http://127.0.0.1:9/secret.mp4";
  _setUpstreamCallerOverride(() => evil2);
  await assert.rejects(
    engine.resolveSources("550", { mediaType: "movie" }),
    /FORBIDDEN_HOST/,
    "Loopback host URLs rejected"
  );
  ok(true, "Loopback host URLs rejected");
});

// ── 13. Legacy HLS playlist support ───────────────────────────────────────
await scenario("13. Legacy HLS playlist payload normalises as HLS", async () => {
  const hlsPayload = {
    sourceId: "mwVault",
    stream: {
      id: "primary",
      type: "playlist",
      playlist: "https://bcdn.hakunaymatata.com/playlist.m3u8?sign=fixturesign",
      captions: [{ id: "c1", url: captionUrl("fight-en"), language: "English", type: "vtt" }],
    },
  };
  _setUpstreamCallerOverride(() => hlsPayload);
  const res = await engine.resolveSources("550", { mediaType: "movie" });
  ok(res.success === true, "Legacy playlist resolves");
  ok(res.sources.length === 1 && res.sources[0].type === StreamFormat.HLS, "Playlist normalises to a single HLS source");
});

// ── 14. Registry: preferred-authoritative integration ─────────────────────
await scenario("14. Registry resolves via movie-scraper with identity echo", async () => {
  _setUpstreamCallerOverride((_id, mediaType, season, episode) => mediaType === "tv" ? tvPayload(season, episode) : moviePayload());
  const res = await extensionRegistry.resolvePlaybackWithFallback("movie-scraper", "1396", { mediaType: "tv", season: 1, episode: 4 });
  ok(res.success === true, "Registry resolution succeeds through movie-scraper");
  ok(res.providerId === "movie-scraper", "Authoritative provider is movie-scraper");
  ok(res.data.media.season === 1 && res.data.media.episode === 4, "Registry preserves S1E4 exactly");
  ok(res.data.sources.length > 0 && res.data.sources[0].type === StreamFormat.MP4, "Sources flow to the direct contract");
});

await scenario("14b. Registry honest failure without provider substitution", async () => {
  _setUpstreamCallerOverride(() => null); // upstream has nothing → adapter returns honest NO_DIRECT_SOURCE object
  const res = await extensionRegistry.resolvePlaybackWithFallback("movie-scraper", "9001", { mediaType: "movie" });
  ok(res.success === false, "Failure reported honestly (success: false)");
  ok(res.providerId === "movie-scraper", "Provider identity stays movie-scraper (no substitution)");
  ok(res.data.error === "NO_DIRECT_SOURCE" && res.data.sources.length === 0, "No demo/unrelated sources substituted");
});

await scenario("14c. Registry shapes ExtensionError failures honestly", async () => {
  _setUpstreamCallerOverride(() => { throw new ExtensionError("UPSTREAM_ERROR", "vault API returned 503"); });
  const res = await extensionRegistry.resolvePlaybackWithFallback("movie-scraper", "550", { mediaType: "movie" });
  ok(res.success === false && res.data.error === "UPSTREAM_ERROR", "UPSTREAM_ERROR shaped as honest failure, not a crash");
  ok(res.providerId === "movie-scraper", "Failed provider remains movie-scraper");
});

await scenario("14d. Unknown preferred provider reports honestly", async () => {
  await assert.rejects(
    extensionRegistry.resolvePlaybackWithFallback("not-a-real-provider", "550", { mediaType: "movie" }),
    /PROVIDER_UNAVAILABLE/,
    "Unknown provider id rejected with PROVIDER_UNAVAILABLE"
  );
  ok(true, "Unknown provider id rejected with PROVIDER_UNAVAILABLE");
});

// ── 15. No-preference auto-chain must NEVER contact direct resolvers ─────
await scenario("15. Auto-chain (no preference) excludes all direct resolvers", async () => {
  _setUpstreamCallerOverride(() => { throw new Error("AUTO-CHAIN MUST NOT CALL movie-scraper"); });
  const res = await extensionRegistry.resolvePlaybackWithFallback(null, "550", { mediaType: "movie" });
  ok(res.success === true, "Auto-chain still resolves via embed adapters");
  ok(res.providerId !== "movie-scraper" && res.playbackType !== PlaybackType.DIRECT, "Auto-chain result is an embed provider, not a substituted direct stream");
});

// ── 16. forceRefresh (refresh=1) plumbing ──────────────────────────────────
await scenario("16. forceRefresh option is accepted and re-mints through the vault caller", async () => {
  // The registry/controller translate ?refresh=1 into options.forceRefresh.
  // With forceRefresh, the vault caller must be reached for a FRESH token
  // mint instead of replaying a potentially burnt cached URL.
  let mintCalls = 0;
  _setUpstreamCallerOverride(async () => {
    mintCalls++;
    return moviePayload({
      extraQualities: { "1080": qualityEntry(`fresh-${mintCalls}`, { se: 0, ep: 0 }) },
    });
  });
  const res = await engine.resolveSources("550", { mediaType: "movie", forceRefresh: true });
  ok(res.success === true && mintCalls === 1, "forceRefresh resolve reached the vault caller and succeeded");
  ok(Array.isArray(res.sources) && res.sources.length >= 1, "fresh resolve returned sources");
  ok(res.sources.some(s => s.quality === "1080p"), "fresh mint includes the new quality (not a cached payload)");
});

// ── Cleanup ────────────────────────────────────────────────────────────────
_setUpstreamCallerOverride(null);

console.log("\n=== movie-scraper Engine Test Suite ===");
console.log(`Test Matrix Completed: ${passed} Passed, ${failed} Failed`);
if (failed > 0) {
  console.log("Failures:");
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
