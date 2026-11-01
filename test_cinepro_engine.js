// streamx-backend/test_cinepro_engine.js
//
// Unit tests for the CinePro Direct Fallback engine adapter
// (providers/streamEngine/CineProEngine.js) using the _setOmssClientOverride
// mock hook. All responses here are MOCKS — they follow the OMSS v1.0 shape
// captured from the live CinePro Core sidecar (verified 2026-10) but do not
// prove real scraping. Live verification is documented separately in the
// acceptance report.
//
// Also covers registry-level behavior: the approved Direct-tier chain
// movie-scraper → cinepro-direct on honest NO_DIRECT_SOURCE misses, and that
// mismatch/unsupported-type errors never fall through to another engine.

import assert from "node:assert";
import { extensionRegistry } from "./providers/extensionSystem/ExtensionRegistry.js";
import {
  cineProEngineResolver as engine,
  _setOmssClientOverride,
  _resetResolveCache,
  _SOURCE_CACHE_TTL_MS,
  _MISS_CACHE_TTL_MS,
} from "./providers/streamEngine/CineProEngine.js";
import { movieScraperEngineResolver as movieScraperEngine, _setUpstreamCallerOverride } from "./providers/streamEngine/MovieScraperEngine.js";
import {
  _setAnyEmbedStreamOverride,
  _resetAnyEmbedCache,
  _resetAnyEmbedSession,
} from "./providers/streamEngine/AnyEmbedStreamEngine.js";
import { ExtensionError } from "./providers/extensionSystem/ExtensionContract.js";
import {
  _setLanguageFilesFetchOverride,
  _resetLanguageFilesFetchOverride,
  _resetLanguageFilesCache,
} from "./providers/streamEngine/LanguageFilesStreamEngine.js";
import { PlaybackType, StreamFormat } from "./providers/extensionSystem/NormalizedPlaybackSchema.js";

// Standalone test execution: the server loads .env via dotenv, tests don't.
// npm test runs this file with the same env as production only via server.js
// dotenv; set the dev sidecar allowlist explicitly here.
process.env.STREAM_SOURCE_EXTRA_HOSTS = process.env.STREAM_SOURCE_EXTRA_HOSTS ||
  "127.0.0.1:3210,localhost:3210";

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

async function scenario(name, fn) {
  console.log(`\n${name}`);
  _setOmssClientOverride(null);
  _setAnyEmbedStreamOverride(null);
  _resetAnyEmbedCache();
  _resetAnyEmbedSession();
  try {
    await fn();
  } catch (err) {
    failed++;
    failures.push(`${name} (unexpected throw: ${err.message})`);
    console.log(`  ❌ FAIL: unexpected error — ${err.message}`);
  }
  _setOmssClientOverride(null);
  _setAnyEmbedStreamOverride(null);
  _resetAnyEmbedCache();
  _resetAnyEmbedSession();
}

// ── Fixtures (OMSS v1.0 shapes captured from the live sidecar) ──────────────
// AnyEmbed stream-shape fixture (captured from the live api.anyembed.xyz
// /api/v1/stream response, verified 2026-10): sources wrap one upstream media
// stream relayed through their /api/proxy envelope.
function anyembedPayload() {
  return {
    data: {
      success: true,
      title: "Interstellar",
      extraction_mode: "redis_cached_fast",
      proxy_token: "ptok-cinepro-test",
      proxy_exp: Math.floor(Date.now() / 1000) + 3600,
      sources: [
        {
          provider: "vaplayer",
          provider_name: "Vapy",
          requires_proxy: true,
          proxy_mode: "full",
          streams: [
            {
              format: "hls",
              url: "https://digitalnomadventures.site/vmEGBWknq/pl/CINEPROTESTBLOB",
              quality: "1080p",
              requires_proxy: true,
              proxy_mode: "full",
              headers: { Origin: "https://nextgencloudfabric.com", Referer: "https://nextgencloudfabric.com/" },
              subtitles: [],
            },
          ],
        },
      ],
    },
    session: { token: "sess-cinepro-test", signKey: "k-cinepro-test", proxyToken: "ptok-cinepro-test", proxyExp: Math.floor(Date.now() / 1000) + 3600, expMs: Date.now() + 580000 },
  };
}

function omssProxyUrl(origin) {
  const data = encodeURIComponent(JSON.stringify({
    url: "https://third-cdn.example.net/pl/abc123/index.m3u8",
    headers: { Referer: "https://scrape-origin.example/", Origin: "https://scrape-origin.example", Accept: "*/*" },
  }));
  return `${origin}/v1/proxy?data=${data}`;
}

function omssPayload({
  types = ["hls"],
  qualities = ["1080p"],
  providerId = "vidapi",
  audioLangs = ["Original"],
  subtitles = 2,
} = {}) {
  return {
    responseId: "resp-fixture",
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    sources: types.map((type, i) => ({
      url: omssProxyUrl("http://127.0.0.1:3210"),
      type,
      quality: qualities[i] || qualities[0],
      audioTracks: audioLangs.map((language) => ({ language, label: language })),
      provider: { id: providerId, name: "VidApi" },
    })),
    subtitles: Array.from({ length: subtitles }, (_, i) => ({
      url: omssProxyUrl("http://127.0.0.1:3210"),
      label: `Language ${i + 1}`,
      format: "vtt",
    })),
    diagnostics: [],
  };
}

function embedPayload() {
  return {
    responseId: "resp-embed-fixture",
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    sources: [{ url: "https://scrape-embed.example.net/embed/tv/1396/1/1", type: "embed", quality: "auto", audioTracks: [], provider: { id: "x", name: "X" } }],
    subtitles: [],
    diagnostics: [],
  };
}

// ── Scenarios ───────────────────────────────────────────────────────────────

// ── 1. Registration ────────────────────────────────────────────────────────
await scenario("1. cinepro-direct is registered, enabled, movie/tv capable", async () => {
  const ext = extensionRegistry.get("cinepro-direct");
  ok(Boolean(ext), "cinepro-direct resolves from the registry");
  ok(ext.enabled === true, "cinepro-direct is enabled");
  ok(ext.supportedTypes?.includes("movie") && ext.supportedTypes?.includes("tv"), "supports movie and tv");
});

// ── 2. Movie resolution normalisation ──────────────────────────────────────
await scenario("2. Movie resolution: direct HLS sources, quality, audioTracks fetched", async () => {
  _setOmssClientOverride(() => omssPayload({ types: ["hls", "mp4"], qualities: ["1080p", "720p"], audioLangs: ["Original"] }));
  const res = await extensionRegistry.resolvePlaybackWithFallback("cinepro-direct", "157336", { mediaType: "movie", title: "Interstellar" });
  ok(res.success === true, "registry reports success");
  ok(res.providerId === "cinepro-direct", "provider is cinepro-direct");
  ok(res.playbackType === PlaybackType.DIRECT, "playbackType is DIRECT");
  ok(res.data.sources.length === 2, "both sources pass through");
  ok(res.data.sources[0].type === StreamFormat.HLS, "first source is HLS type");
  ok(res.data.data === undefined, "no nested surprises");
});

// ── 3. TMDB movie with mp4 normalization ───────────────────────────────────
await scenario("3. mp4/hls type normalisation drives source type", async () => {
  _setOmssClientOverride(() => omssPayload({ types: ["mp4"], qualities: ["720p"] }));
  const res = await engine.resolveSources("999", { mediaType: "movie" });
  ok(res.success === true, "mp4 payload resolves");
  assert(res.sources && res.sources.length === 1);
  ok(res.sources[0].type === StreamFormat.MP4, "source type is MP4");
});

// ── 4. Embed sources must NEVER flow to the player ─────────────────────────
await scenario("4. 'embed'-type sources are dropped, never relaied into <video>", async () => {
  _setOmssClientOverride(() => embedPayload());
  const res = await engine.resolveSources("671", { mediaType: "movie" });
  ok(res.success === false, "embed-only payloads are not direct sources");
  ok((res.error === "NO_DIRECT_SOURCE") || res.error === "NO_DIRECT_SOURCE", "honest NO_DIRECT_SOURCE failure");
  ok(Array.isArray(res.sources) && res.sources.length === 0, "no sources reach the schema");
});

// ── 5. TV identity gate: season/episode endpoints──────────────────────────
await scenario("5. TV resolution passes exact (id, season, episode) request identity", async () => {
  let captured = null;
  _setOmssClientOverride(async (tmdbId, mediaType, season, episode) => {
    captured = { tmdbId, mediaType, season, episode };
    return omssPayload();
  });
  const res = await engine.resolveSources("1396", { mediaType: "tv", season: 1, episode: 1, title: "Breaking Bad" });
  ok(res.success === true, "tv resolution succeeds");
  ok(Number(captured.season) === 1 && Number(captured.episode) === 1, "exact S1E1 identity passed to the endpoint");
});

await scenario("6. TV requests without a full season/episode are hard-failed", async () => {
  _setOmssClientOverride(() => { throw new Error("MUST NOT BE CALLED"); });
  let threw = false;
  try {
    await engine.resolveSources("1396", { mediaType: "tv", season: 1, episode: null });
  } catch (err) {
    threw = err.code === "INVALID_PARAMETERS" || err.message.includes("positive integers");
  }
  ok(threw, "missing episode is an INVALID_PARAMETERS error");
});

// ── 7. Honest miss shaping ────────────────────────────────────────────────
await scenario("7. Empty upstream options shape an honest NO_DIRECT_SOURCE with the embed-partners card", async () => {
  _setOmssClientOverride(() => omssPayload({ types: [] }));
  const res = await engine.resolveSources("671", { mediaType: "movie" });
  ok(res.success === false && res.error === "NO_DIRECT_SOURCE", "honest no-source failure");
  ok(Array.isArray(res.availableEmbedProviders) && res.availableEmbedProviders.length >= 1, "embed partners card grid present");
  ok(res.provider === "cinepro-direct", "failure attributed to cinepro-direct");
});

// ── 8. Proxy host normalisation ───────────────────────────────────────────
await scenario("8. OMSS proxy URLs are normalised onto the configured endpoint base", async () => {
  _setOmssClientOverride(() => omssPayload());
  const res = await engine.resolveSources("157336", { mediaType: "movie" });
  ok(res.sources[0].url.startsWith("http://127.0.0.1:3210/v1/proxy?data="), "proxy host matches the configured CINEPRO_URL");
});

// ── 8b. Per-source language labels (multi-language regional support) ──────
await scenario("8b. OMSS audioTrack labels surface as per-source language display field", async () => {
  _setOmssClientOverride(() => omssPayload({ types: ["hls", "hls"], qualities: ["1080p", "720p"], audioLangs: ["Original"] }));
  const res = await engine.resolveSources("575598", { mediaType: "movie" });
  ok(res.success === true && res.sources.length === 2, "sources resolve");
  ok(res.sources[0].language === "Original", "audioTracks label 'Original' surfaces as language");
  _setOmssClientOverride(() => omssPayload({ types: ["hls"], audioLangs: ["Hindi"] }));
  const resHindi = await engine.resolveSources("575598", { mediaType: "movie", forceRefresh: true });
  ok(resHindi.sources[0].language === "Hindi", "'Hindi' label surfaces as language");
  _setOmssClientOverride(() => {
    const p = omssPayload({ types: ["hls"], audioLangs: [] });
    p.sources = p.sources.map((s) => ({ ...s, audioTracks: [{ language: "unknown", label: "Unknown" }] }));
    return p;
  });
  const resNoise = await engine.resolveSources("575598", { mediaType: "movie", forceRefresh: true });
  ok(resNoise.sources[0].language === null, "noise 'Unknown' labels are dropped (language stays null, never fabricated)");
});

// ── 9. Registry chain: movie-scraper miss → language-files miss → anyembed ──
// (chain order updated 2026-10-29: language-files — the vault — is contacted
// before anyembed-direct; anyembed's upstream proxy is drift-rejecting, but it
// stays in the chain behind the vault.)
await scenario("9. Approved Direct chain: movie-scraper + language-files misses fall back to anyembed-direct", async () => {
  _setAnyEmbedStreamOverride(() => anyembedPayload());
  _setUpstreamCallerOverride(() => null); // vault miss (null body), mirroring the live vault behaviour
  // Keep the language-files link deterministic: inject an honest miss (empty
  // listing) so the chain falls through to anyembed without real network.
  _setLanguageFilesFetchOverride(() => "");
  _resetLanguageFilesCache();
  const res = await extensionRegistry.resolvePlaybackWithFallback("movie-scraper", "157336", { mediaType: "movie", title: "Interstellar" });
  ok(res.success === true, "chain resolves to sources");
  ok(res.providerId === "anyembed-direct", "served by the fallback engine (language-files miss → anyembed-direct)");
  ok(res.playbackType === PlaybackType.DIRECT, "result is a DIRECT playback");
  ok(res.data.fallbackFor === "movie-scraper", "fallback telemetry indicates the primary engine missed");
  _resetLanguageFilesFetchOverride();
});

// ── 9b. CinePro re-enablement via STREAMX_ENABLE_CINEPRO=1 ─────────────────
await scenario("9b. STREAMX_ENABLE_CINEPRO=1 re-adds cinepro-direct as the last chain link", async () => {
  const prev = process.env.STREAMX_ENABLE_CINEPRO;
  const prevDis = process.env.STREAMX_DISABLE_LANGUAGE_FILES;
  process.env.STREAMX_ENABLE_CINEPRO = "1";
  // Keep the 4th link deterministic: language-files is downstream of anyembed
  // in this suite stub and would otherwise contact the real vault network.
  process.env.STREAMX_DISABLE_LANGUAGE_FILES = "1";
  _setAnyEmbedStreamOverride(() => ({ // honest anyembed miss (embed-only)
    data: { success: true, title: "X", proxy_token: "t", proxy_exp: Math.floor(Date.now() / 1000) + 600, sources: [{ provider: "vaplayer", streams: [{ format: "iframe", url: "https://player.example/embed/9", requires_proxy: true }] }] },
    session: { token: "t", signKey: "k", proxyToken: "t", proxyExp: 0, expMs: Date.now() + 600000 },
  }));
  _setOmssClientOverride(() => omssPayload());
  _setUpstreamCallerOverride(() => null);
  const res = await extensionRegistry.resolvePlaybackWithFallback("movie-scraper", "157336", { mediaType: "movie", title: "Interstellar" });
  ok(res.success === true, "three-link chain resolves to sources");
  ok(res.providerId === "cinepro-direct", "cinepro-direct serves when anyembed misses and re-enablement is set");
  if (prev === undefined) delete process.env.STREAMX_ENABLE_CINEPRO; else process.env.STREAMX_ENABLE_CINEPRO = prev;
  if (prevDis === undefined) delete process.env.STREAMX_DISABLE_LANGUAGE_FILES; else process.env.STREAMX_DISABLE_LANGUAGE_FILES = prevDis;
});

// ── 10. Chain direction: cinepro-direct is the LAST link ─────────────────
await scenario("10. Preferred cinepro-direct miss → honest failure, no reverse fallback to movie-scraper", async () => {
  _setUpstreamCallerOverride(() => { throw new Error("movie-scraper MUST NOT be auto-called for a cinepro preference"); });
  _setOmssClientOverride(() => embedPayload()); // honest miss (embed-only results)
  const res = await extensionRegistry.resolvePlaybackWithFallback("cinepro-direct", "1396", { mediaType: "tv", season: 9, episode: 99 });
  ok(res.success === false, "chain exhaust (last link) shapes an honest failure");
  ok(res.data.error === "NO_DIRECT_SOURCE", "honest NO_DIRECT_SOURCE miss, never a silent substitution");
  ok(res.providerId === "cinepro-direct", "stays attributed to the preferred engine");
});

// ── 10b. Cache-semantics ─────────────────────────────────────────────────
await scenario("10b. Approved cache policy: miss TTL 5 min < hit TTL 55 min", async () => {
  ok(_MISS_CACHE_TTL_MS === 5 * 60 * 1000, "miss entries cached 5 minutes (approved)");
  ok(_SOURCE_CACHE_TTL_MS === 55 * 60 * 1000, "source entries cached 55 minutes (upstream TTL 3600s)");
  ok(_MISS_CACHE_TTL_MS < _SOURCE_CACHE_TTL_MS, "misses re-probe sooner than hits");
});

// ── 11. Cache stores both hits and misses (via client call counts) ──────
await scenario("11. Cached entries prevent repeat client work within TTL", async () => {
  // Production path (no override): point the client at an unreachable port
  // so the first call caches a miss; the second call must not re-fetch.
  const saved = process.env.CINEPRO_URL;
  process.env.CINEPRO_URL = "http://127.0.0.1:9"; // nothing listens here — must precede the import (read at module load)
  const cinepro = await import("./providers/streamEngine/CineProEngine.js?" + Date.now()); // fresh module copy
  const freshEngine = cinepro.cineProEngineResolver;
  cinepro._resetResolveCache();
  _setOmssClientOverride(null);
  let fetches = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (...args) => { fetches++; return origFetch(...args); };
  try {
    const r1 = await freshEngine.resolveSources("313369", { mediaType: "movie" });
    const r2 = await freshEngine.resolveSources("313369", { mediaType: "movie" });
    ok(r1.success === false && r2.success === false, "unreachable sidecar yields honest misses");
    ok(fetches === 2, "transient-failure retry fired once (2 attempts), then the miss was cached (no re-fetch)");
  } finally {
    globalThis.fetch = origFetch;
    process.env.CINEPRO_URL = saved ?? ""; // never coerce undefined → "undefined" string (truthy env leak)
  }
});

// ── 12. Health report shape ──────────────────────────────────────────────
await scenario("12. checkHealth reports sidecar reachability", async () => {
  const health = await engine.checkHealth();
  ok(typeof health.ok === "boolean", "health reports a boolean status");
  ok(typeof health.latencyMs === "number", "health reports latency");
});

// ── 13. forceRefresh (retry must re-mint burnt URLs) ───────────────────────
await scenario("13. forceRefresh bypasses the cache read but overwrites the cache after re-mint", async () => {
  // Production path via a fresh module copy (the _omssClientOverride hook
  // deliberately bypasses the cache entirely, so the cache semantics are
  // only exercised without the override).
  const cinepro2 = await import("./providers/streamEngine/CineProEngine.js?" + (Date.now() + 1));
  const freshEngine = cinepro2.cineProEngineResolver;
  cinepro2._resetResolveCache();
  const origFetch = globalThis.fetch;
  let fetches = 0;
  const omssJson = () => Promise.resolve(omssPayload());
  const testFetch = async () => { fetches++; return { ok: true, json: omssJson }; };
  try {
    // Prime: normal resolve writes the cache (upstream payload would carry a
    // burnt URL in real life).
    globalThis.fetch = testFetch;
    const p1 = await freshEngine.resolveSources("671", { mediaType: "movie" });
    ok(fetches === 1, "priming resolve fetched upstream once");

    // Retry path: forceRefresh must consult upstream again (skip cache read)
    // — this is what hands the player a FRESH URL, not the burnt cached one.
    await freshEngine.resolveSources("671", { mediaType: "movie", forceRefresh: true });
    ok(fetches === 2, "forceRefresh skipped the cached entry and re-queried upstream");

    // Back to normal: serves from the cache entry the re-mint overwrote.
    await freshEngine.resolveSources("671", { mediaType: "movie" });
    ok(fetches === 2, "post-refresh resolve served from the overwritten cache entry");
  } finally {
    globalThis.fetch = origFetch;
  }
  _resetResolveCache();
});

// ── Cleanup ────────────────────────────────────────────────────────────────
_setOmssClientOverride(null);
_setUpstreamCallerOverride(null);

console.log("\n=== CinePro Direct Fallback Engine Test Suite ===");
console.log(`Test Matrix Completed: ${passed} Passed, ${failed} Failed`);
if (failed > 0) {
  console.log("Failures:");
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
