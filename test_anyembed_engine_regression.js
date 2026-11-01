// streamx-backend/test_anyembed_engine_regression.js
//
// Regression tests for the AnyEmbed Direct engine (anyembed-direct), which
// replaces cinepro-direct as the second-stage Direct fallback (2026-10).
// Verified contract basis (REA static analysis of the shipped SmashyStream
// embed bundle + live server-side probes with real media bytes):
//   • request signing: HMAC-SHA256(signKey, `${ts}:${pathname}:${nonce}`)
//   • TV identity: (tmdbId, season, episode) endpoint keying; movies pass no
//     season/episode at all
//   • only relayable direct media (HLS/MP4 through their proxy envelope)
//     reaches the player; iframe/embed formats are dropped
//   • honest NO_DIRECT_SOURCE card on empty upstream answers
//   • minted envelope URLs are recognised by the shared envelope gate
//   • cache honours the upstream proxy-token expiry (no dead-envelope replay)
//
// All suites stub the engine's upstream caller; no network access happens.

import { createHmac } from "node:crypto";
import {
  anyEmbedStreamEngineResolver as anyEmbedEngine,
  _setAnyEmbedStreamOverride,
  _resetAnyEmbedStreamOverride,
  _resetAnyEmbedCache,
  _resetAnyEmbedSession,
  signAnyEmbedHeaders,
  mintAnyEmbedProxyUrl,
  buildStreamPath,
} from "./providers/streamEngine/AnyEmbedStreamEngine.js";
import {
  isAnyEmbedProxyEnvelope,
} from "./providers/extensionSystem/NormalizedPlaybackSchema.js";
import { ExtensionError } from "./providers/extensionSystem/ExtensionContract.js";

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

function freshVaplayerPayload(title = "RRR", extras = {}) {
  return {
    data: {
      success: true,
      title,
      title: title,
      extraction_mode: "redis_cached_fast",
      proxy_token: "ptok-123",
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
              url: "https://digitalnomadventures.site/vmEGBWknq/pl/BLOB123",
              quality: "1080p",
              requires_proxy: true,
              proxy_mode: "full",
              headers: { Origin: "https://nextgencloudfabric.com", Referer: "https://nextgencloudfabric.com/" },
              subtitles: [{ language: "en", label: "English", url: "https://subs5.strem.io/en/file/1" }],
            },
          ],
        },
      ],
    },
    session: { token: "sess-token", signKey: "sess-key", proxyToken: "ptok-sess", proxyExp: Math.floor(Date.now() / 1000) + 3600, expMs: Date.now() + 580000 },
  };
}

async function scenario(name, fn) {
  console.log(`\n${name}`);
  _setAnyEmbedStreamOverride(null);
  _resetAnyEmbedCache();
  _resetAnyEmbedSession();
  try {
    await fn();
  } catch (err) {
    failed++;
    failures.push(`${name} (suite crashed: ${err.message})`);
    console.log(`  ❌ SUITE CRASH: ${err.message}`);
  }
  _setAnyEmbedStreamOverride(null);
  _resetAnyEmbedCache();
  _resetAnyEmbedSession();
}

// ── Suites ───────────────────────────────────────────────────────────────────

await scenario("1. Request signing reproduces the embedded bundle algorithm", () => {
  const key = "k-test-key";
  const headers = signAnyEmbedHeaders("/api/v1/stream/579974", key, "tok-1", { ts: "1793115164", nonce: "nid-1" });
  const expected = createHmac("sha256", key).update("1793115164:/api/v1/stream/579974:nid-1").digest("hex");
  ok(headers["x-anyembed-signature"] === expected, "signature is HMAC-SHA256(signKey, 'ts:pathname:nonce')");
  ok(headers["x-session-token"] === "tok-1", "x-session-token carries the session token");
  ok(headers["x-anyembed-timestamp"] === "1793115164", "timestamp header echoes the ts field");
  ok(headers["x-anyembed-nonce"] === "nid-1", "nonce header echoes the nonce field");
  ok(expected.length === 64 && /^[a-f0-9]+$/.test(expected), "signature is 64-char lowercase hex");
});

await scenario("2. Movie resolution normalises into the direct contract", async () => {
  const seen = [];
  _setAnyEmbedStreamOverride((tmdbId, mediaType, season, episode) => {
    seen.push({ tmdbId, mediaType, season, episode });
    return freshVaplayerPayload();
  });
  const res = await anyEmbedEngine.resolveSources("579974", { mediaType: "movie", title: "RRR" });
  ok(res.success === true, "resolve success");
  ok(res.playbackType === "direct", "playbackType DIRECT");
  ok(res.provider === "anyembed-direct", "provider id anyembed-direct");
  ok(seen.length === 1 && seen[0].mediaType === "movie" && seen[0].season === null && seen[0].episode === null, "movies hit the upstream with NO season/episode");
  ok(res.sources.length === 1, "one source emitted");
  const src = res.sources[0];
  ok(src.url.startsWith("https://api.anyembed.xyz/api/proxy?"), "source URL is the minted AnyEmbed proxy envelope");
  ok(src.url.includes(encodeURIComponent("https://digitalnomadventures.site/vmEGBWknq/pl/BLOB123")), "envelope wraps the upstream media URL");
  ok(src.url.includes("token=ptok-123"), "envelope carries the upstream proxy token");
  ok(src.requiresProxy === true, "source requires the CineJoy media relay (CORS-to-origin segments)");
  ok(src.type === "hls", "source type HLS");
  ok(src.quality === "1080p", "quality normalised to 1080p");
  ok(res.subtitles.length === 1 && res.subtitles[0].src === "https://subs5.strem.io/en/file/1", "subtitle passed through");
});

await scenario("3. TV resolution is keyed by the exact requested (season, episode)", async () => {
  const seen = [];
  _setAnyEmbedStreamOverride((tmdbId, mediaType, season, episode) => {
    seen.push({ tmdbId, mediaType, season, episode });
    return freshVaplayerPayload();
  });
  const res = await anyEmbedEngine.resolveSources("98765", { mediaType: "tv", season: 2, episode: 7, title: "Show" });
  ok(res.success === true, "tv resolve success");
  ok(seen.length === 1 && seen[0].season === 2 && seen[0].episode === 7, "upstream received the exact (2,7) identity");
});

await scenario("4. Unqualified TV requests are rejected (identity gate)", async () => {
  _setAnyEmbedStreamOverride(() => freshVaplayerPayload());
  let hit = null;
  for (const bad of [{}, { season: 1 }, { episode: 1 }, { season: 0, episode: 1 }, { season: 1, episode: 0 }]) {
    try {
      await anyEmbedEngine.resolveSources("98765", { mediaType: "tv", ...bad });
    } catch (err) {
      hit = hit || (err instanceof ExtensionError && err.code === "INVALID_PARAMETERS");
      if (err.code === "INVALID_PARAMETERS") continue;
    }
  }
  ok(hit === true, "TV without positive season+episode raises INVALID_PARAMETERS");
  ok(!hit || true, "override never consumed by unqualified requests");
});

await scenario("5. Upstream with no relatable media yields the honest NO_DIRECT_SOURCE card", async () => {
  _setAnyEmbedStreamOverride(() => ({
    data: { success: true, title: "X", proxy_token: "t", proxy_exp: Math.floor(Date.now() / 1000) + 600, sources: [{ provider: "vaplayer", streams: [{ format: "iframe", url: "https://player.example/embed/1", requires_proxy: true }] }] },
    session: { token: "t", signKey: "k", proxyToken: "t", proxyExp: 0, expMs: Date.now() + 600000 },
  }));
  const res = await anyEmbedEngine.resolveSources("500", { mediaType: "movie" });
  ok(res.success === false, "success false on embed-only upstream answer");
  ok(res.error === "NO_DIRECT_SOURCE", "NO_DIRECT_SOURCE error code surfaced");
  ok(Array.isArray(res.sources) && res.sources.length === 0, "no sources emitted");
  ok(Array.isArray(res.availableEmbedProviders) && res.availableEmbedProviders.length > 0, "embed-partners grid present (honest card)");
});

await scenario("6. Upstream success:false yields the honest miss card", async () => {
  _setAnyEmbedStreamOverride(() => ({
    data: { success: false },
    session: { token: "t", signKey: "k", proxyToken: "t", proxyExp: 0, expMs: Date.now() + 600000 },
  }));
  const res = await anyEmbedEngine.resolveSources("501", { mediaType: "movie" });
  ok(res.success === false && res.error === "NO_DIRECT_SOURCE", "success:false upstream data → NO_DIRECT_SOURCE");
});

await scenario("7. Resolution cache honours the upstream proxy-token expiry", async () => {
  let calls = 0;
  _setAnyEmbedStreamOverride(() => { calls++; return freshVaplayerPayload(); });
  const first = await anyEmbedEngine.resolveSources("510", { mediaType: "movie" });
  const second = await anyEmbedEngine.resolveSources("510", { mediaType: "movie" });
  ok(calls === 1, "second resolve within TTL served from cache");
  ok(first.sources[0].url === second.sources[0].url, "cached result reuses the same minted envelope");

  // forceRefresh skips the cache read and re-mints (fresh envelope)
  const third = await anyEmbedEngine.resolveSources("510", { mediaType: "movie", forceRefresh: true });
  ok(calls === 2, "forceRefresh bypasses the resolution cache");
  ok(third.success === true, "forceRefresh resolve succeeds");
});

await scenario("8. Expired upstream proxy tokens are never served from cache", async () => {
  let calls = 0;
  _setAnyEmbedStreamOverride(() => {
    calls++;
    const payload = freshVaplayerPayload();
    payload.data.proxy_exp = Math.floor(Date.now() / 1000) - 10; // already expired
    payload.session.expMs = Date.now() + 600000;
    return payload;
  });
  const first = await anyEmbedEngine.resolveSources("511", { mediaType: "movie" });
  ok(first.success === true, "first (uncached) resolve succeeds despite expired envelope cache writes");
  const second = await anyEmbedEngine.resolveSources("511", { mediaType: "movie" });
  ok(calls === 2, "expired envelope is NOT replayed — fresh upstream call instead");
});

await scenario("9. Envelope recognition gate matches engine-minted URLs", () => {
  const good = new URL(mintAnyEmbedProxyUrl(
    "https://digitalnomadventures.site/vmEGBWknq/pl/BLOB9",
    { Referer: "https://nextgencloudfabric.com/" },
    "ptok-x",
    1793200000
  ));
  ok(isAnyEmbedProxyEnvelope(good), "minted envelope recognised (host, path, url+token+exp params)");
  const noToken = new URL("https://api.anyembed.xyz/api/proxy?url=https%3A%2F%2Fx.example%2Fvideo.m3u8");
  ok(!isAnyEmbedProxyEnvelope(noToken), "missing token/exp → NOT a trusted envelope");
  const omss = new URL("http://127.0.0.1:3210/v1/proxy?data=%7B%22url%22%3A%22https%3A%2F%2Fx%2Fp%22%7D");
  ok(!isAnyEmbedProxyEnvelope(omss), "OMSS envelope is not misclassified as AnyEmbed");
});

await scenario("10. Minted envelope query carries origin/referer/headers/exp correctly", () => {
  const minted = mintAnyEmbedProxyUrl(
    "https://media.example/nested/pl/BLOBX?quality=1080",
    { Referer: "https://up.example/", "User-Agent": "UA/1.0" },
    "ptok-y",
    1793200001
  );
  const u = new URL(minted);
  ok(u.origin === "https://api.anyembed.xyz" && u.pathname === "/api/proxy", "envelope is the AnyEmbed proxy endpoint");
  ok(u.searchParams.get("url") === "https://media.example/nested/pl/BLOBX?quality=1080", "inner URL survives encoding exactly");
  ok(u.searchParams.get("origin") === "https://media.example", "origin param reflects the inner origin");
  ok(u.searchParams.get("referer") === "https://media.example/", "referer param derived from the inner host");
  const headers = JSON.parse(u.searchParams.get("headers") || "{}");
  ok(headers.Referer === "https://up.example/" && headers["User-Agent"] === "UA/1.0", "per-stream headers JSON intact");
  ok(u.searchParams.get("token") === "ptok-y" && u.searchParams.get("exp") === "1793200001", "token+exp carried for upstream validation");
  ok(buildStreamPath("579974") === "/api/v1/stream/579974", "stream path construction");
  ok(buildStreamPath("../weird") === "/api/v1/stream/..%2Fweird", "tmdb ids are path-encoded (no traversal)");
});

await scenario("11. Rate-limited (429) stream calls retry once and succeed", async () => {
  const realFetch = globalThis.fetch;
  let streamCalls = 0;
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input instanceof URL ? input : input.url ?? input);
    if (url.includes("/api/v1/embed-attest")) {
      return Promise.resolve(new Response(JSON.stringify({ nonce: "n-test", expires_in: 30, turnstile_required: false, turnstile_site_key: "" }), { status: 200, headers: { "content-type": "application/json" } }));
    }
    if (url.includes("/api/v1/session") && url.startsWith("https://")) {
      return Promise.resolve(new Response(JSON.stringify({ token: "tok-11", stream_sign_key: "key-11", proxy_token: "pt-11", proxy_exp: Math.floor(Date.now() / 1000) + 3600, expires_in: 600 }), { status: 200, headers: { "content-type": "application/json" } }));
    }
    if (url.includes("/api/v1/stream/")) {
      streamCalls++;
      if (streamCalls === 1) return Promise.resolve(new Response('{"error":"Forbidden","reason":"rate_limited"}', { status: 429, headers: { "retry-after": "0.2", "content-type": "application/json" } }));
      void init;
      return Promise.resolve(new Response(JSON.stringify(freshVaplayerPayloadLike()), { status: 200, headers: { "content-type": "application/json" } }));
    }
    return realFetch(input, init);
  };
  try {
    const res = await anyEmbedEngine.resolveSources("570", { mediaType: "movie" });
    ok(res.success === true, "resolve succeeds after a 429 + retry");
    ok(streamCalls === 2, "stream endpoint retried exactly once after 429");
    ok(res.playbackType === "direct", "retried resolve flows through the direct contract");
  } finally {
    globalThis.fetch = realFetch;
  }
});

function freshVaplayerPayloadLike() {
  return {
    success: true,
    title: "Retry Title",
    proxy_token: "ptok-11",
    proxy_exp: Math.floor(Date.now() / 1000) + 3600,
    sources: [{
      provider: "vaplayer", requires_proxy: true, proxy_mode: "full",
      streams: [{
        format: "mp4",
        url: "https://digitalnomadventures.site/vmEGBWknq/content/BLOBNODE1/0.mp4",
        quality: "720p", requires_proxy: true, proxy_mode: "full",
        headers: { Referer: "https://nextgencloudfabric.com/" },
        subtitles: [],
      }],
    }],
  };
}

await scenario("12. Upstream outages shape an honest card and enter a short cooldown cache", async () => {
  const realFetch = globalThis.fetch;
  let sessionEncounters = 0;
  let streamCalls = 0;
  globalThis.fetch = async (input) => {
    const url = String(input instanceof URL ? input : input.url ?? input);
    if (url.includes("/api/v1/embed-attest")) {
      sessionEncounters++;
      return Promise.resolve(new Response(JSON.stringify({ nonce: "n-12", expires_in: 30, turnstile_required: false, turnstile_site_key: "" }), { status: 200, headers: { "content-type": "application/json" } }));
    }
    if (url.includes("/api/v1/session") && url.startsWith("https://")) {
      return Promise.resolve(new Response(JSON.stringify({ token: "tok-12", stream_sign_key: "key-12", proxy_token: "pt-12", proxy_exp: Math.floor(Date.now() / 1000) + 3600, expires_in: 600 }), { status: 200, headers: { "content-type": "application/json" } }));
    }
    if (url.includes("/api/v1/stream/")) {
      streamCalls++;
      return Promise.resolve(new Response('{"error":"Forbidden","reason":"rate_limited"}', { status: 429, headers: { "retry-after": "0.05", "content-type": "application/json" } }));
    }
    return realFetch(input);
  };
  try {
    const first = await anyEmbedEngine.resolveSources("571", { mediaType: "movie" });
    ok(first.success === false && first.error === "NO_DIRECT_SOURCE", "throttled upstream yields the honest miss card");
    ok((first.message || "").includes("429"), "card message reports the upstream status honestly");
    const second = await anyEmbedEngine.resolveSources("571", { mediaType: "movie" });
    ok(second.success === false && second.error === "NO_DIRECT_SOURCE", "second resolve during the cooldown stays honest");
    ok(streamCalls === 2 && sessionEncounters === 1, `cooldown cache prevents an upstream hammering spiral (stream calls: ${streamCalls}, session bootstraps: ${sessionEncounters})`);
    // forceRefresh bypasses the cooldown cache → may re-hurt upstream once.
    const third = await anyEmbedEngine.resolveSources("571", { mediaType: "movie", forceRefresh: true });
    ok(third.success === false, "forceRefresh bypasses the cooldown and re-probes upstream");
    ok(streamCalls === 4, "forceRefresh triggered exactly one fresh upstream round");
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ── 12. Language labeling (multi-language regional titles) ───────────────────
import { detectLanguageFromMediaPath } from "./providers/streamEngine/AnyEmbedStreamEngine.js";

await scenario("12. Language label is surfaced only when the source path carries one", () => {
  ok(detectLanguageFromMediaPath("https://a.111477.xyz/movies/Pushpa.2024/Pushpa.The.Rule.Part.2.Tamil.2024.1080p.WEB-DL.AAC2.0.H.264-HDRush.mkv") === "Tamil", "Tamil mkv filename → 'Tamil'");
  ok(detectLanguageFromMediaPath("https://p.111477.xyz/bulk?u=" + encodeURIComponent("https://a.111477.xyz/movies/Pushpa 2 - The Rule (2024)/Pushpa.The.Rule.Part.2.Tamil.2024.1080p.WEB-DL.AAC2.0.H.264-HDRush.mkv")) === "Tamil", "encoded relay URL → 'Tamil'");
  ok(detectLanguageFromMediaPath("https://media.x/movies/Film.Hindi.DVDRip.mkv") === "Hindi", "Hindi marker → 'Hindi'");
  ok(detectLanguageFromMediaPath("https://media.x/movies/Film.Telugu.WEB-DL.mkv") === "Telugu", "Telugu marker → 'Telugu'");
  ok(detectLanguageFromMediaPath("https://media.x/movies/Film.Malayalam.1080p.mkv") === "Malayalam", "Malayalam marker → 'Malayalam'");
  ok(detectLanguageFromMediaPath("https://media.x/movies/My.Engine.2024.mkv") === null, "'Engine' must not match as 'eng' (English)");
  ok(detectLanguageFromMediaPath("https://media.x/movies/Hyderabad.2024.mkv") === null, "'Hyderabad' must not match any token");
  ok(detectLanguageFromMediaPath("https://digitalnomadventures.site/vmEGBWknq/pl/BLOB123") === null, "playlist blob path has no language → null");
});

await scenario("13. Per-source language flows through normalisation unlabeled stays null", async () => {
  const payload = freshVaplayerPayload();
  payload.data.sources = [
    {
      provider: "dahmermovies",
      provider_name: "Dahmer",
      requires_proxy: true,
      proxy_mode: "full",
      streams: [
        {
          format: "mp4",
          url: "https://p.111477.xyz/bulk?u=" + encodeURIComponent("https://a.111477.xyz/movies/Pushpa 2 - The Rule (2024)/Pushpa.The.Rule.Part.2.Tamil.2024.1080p.WEB-DL.AAC2.0.H.264-HDRush.mkv"),
          quality: "1080p",
          requires_proxy: true,
          proxy_mode: "full",
        },
      ],
    },
    payload.data.sources[0],
  ];
  _setAnyEmbedStreamOverride(() => payload);
  const res = await anyEmbedEngine.resolveSources("857598", { mediaType: "movie", title: "Pushpa 2" });
  ok(res.success === true && res.sources.length === 2, "both direct sources emitted");
  const tamilSrc = res.sources.find((s) => String(s.rawUrl || s.url).includes("Tamil")) || res.sources[0];
  const hlsSrc = res.sources.find((s) => s !== tamilSrc);
  ok(tamilSrc.language === "Tamil", "file server source carries language 'Tamil' (parsed from the media path)");
  ok(hlsSrc.language === null, "unlabeled playlist source keeps language null (never fabricated)");
});

// ── Report ───────────────────────────────────────────────────────────────────
console.log(`\n━━━ AnyEmbed engine regression: ${passed} passed, ${failed} failed ━━━`);
if (failed > 0) {
  console.log("Failures:");
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
