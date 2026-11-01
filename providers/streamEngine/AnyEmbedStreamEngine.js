// streamx-backend/providers/streamEngine/AnyEmbedStreamEngine.js
//
// CineJoy Direct Stream engine for the AnyEmbed aggregator (-- the upstream
// that powers SmashyStream's direct playback). Replaces the CinePro Core
// sidecar as the second-stage Direct fallback: the CinePro sidecar depends on
// a locally-run server and third-party scrapers that kept timing out, while
// the AnyEmbed API answers the SAME upstream media host CinePro relayed
// (digitalnomadventures.site — which CF-403s this deployment's IP when
// fetched directly) through its own public proxy edge, reachable from here.
//
// Contract (reverse-engineered 2026-10 with REA from the shipped embed bundle
// https://embed.smashystream.com/assets/index-u0NEgjkL.js and verified by
// server-side probes with real media bytes):
//
//   1. GET {API}/api/v1/embed-attest
//        → { nonce, expires_in(~30s), turnstile_required }
//   2. GET {API}/api/v1/session      [x-embed-attest: <nonce>]
//        → { token, stream_sign_key, proxy_token, proxy_exp, expires_in(~600s) }
//   3. Request signing (HMAC-SHA256, hex):
//        message     = `${unixSeconds}:${pathname}:${uuid}`
//        signature   = HMAC(signKey, message)      // pathname WITHOUT query!
//        headers     = x-session-token, x-anyembed-timestamp,
//                      x-anyembed-nonce, x-anyembed-signature
//   4. GET {API}/api/v1/stream/${tmdbId}?force_provider=<p>
//        (TV additionally: &is_tv=true&season=N&episode=N)
//        → { success, title, sources:[{provider, streams:[{format, url,
//             quality, headers, requires_proxy, proxy_mode, subtitles}]}],
//            proxy_token, proxy_exp }
//   5. Media relay (minted here, relayed by the frontend through CineJoy's
//      /api/extensions/proxy — their segment responses send ACAO:
//      https://anyembed.xyz, which cross-origin <video>/hls.js loads fail):
//        {API}/api/proxy?url=<enc>&[headers=<enc JSON of stream.headers>]
//               &origin=<enc>&referer=<enc>&token=<proxy_token>&exp=<proxy_exp>
//      NOTE: {API}/api/proxy REJECTS non-browser User-Agents with 401 (probed);
//      the CineJoy relay presents a browser-like UA for this envelope target.
//
// Design contract (consistent with MovieScraperEngine / CineProEngine):
//   • movie/tv only; TV requests REQUIRE positive (season, episode) and the
//     upstream endpoint is keyed by (tmdbId, season, episode), so content
//     identity is enforced by construction — an episode request can never
//     return another episode's source.
//   • Only DIRECT media URLs (hls/mp4 via their proxy envelope) flow to the
//     player. iframe/embed-format streams are dropped, never relayed.
//   • Honest failures: empty source list → NO_DIRECT_SOURCE card (the
//     frontend shows its static embed-partners grid); no silent fallbacks.
//   • Support perceivable easy-off toggles:
//       STREAMX_ANYEMBED_TIMEOUT_MS   (per-upstream-call budget, default 30000)
//       STREAMX_ANYEMBED_PROVIDER     (force_provider, default "vaplayer")
//       STREAMX_DISABLE_ANYEMBED=1    (health reports disabled; the registry
//                                      also drops the engine from the chain)
//   • Cached resolutions honour the upstream proxy_exp TTL (URLs are minted
//     per-session by their API and expire; replaying a dead minted URL is
//     what produced the old "stuck loading" UX pattern with CinePro).

import crypto from "node:crypto";
import { ExtensionProvider, ExtensionError } from "../extensionSystem/ExtensionContract.js";
import {
  ContentType,
  PlaybackType,
  StreamFormat,
  createNormalizedPlaybackResult,
  isAnyEmbedProxyEnvelope,
} from "../extensionSystem/NormalizedPlaybackSchema.js";

// ── Configuration ────────────────────────────────────────────────────────────
export const ANYEMBED_API_URL = (process.env.STREAMX_ANYEMBED_API_URL || "https://api.anyembed.xyz").replace(/\/+$/, "");
const EMBED_PARENT_REFERER = "https://embed.smashystream.com/";
const DEFAULT_PROVIDER = process.env.STREAMX_ANYEMBED_PROVIDER || "vaplayer";

const anyembedHeaders = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  Accept: "*/*",
  "Accept-Language": "en-US,en;q=0.9",
  Referer: EMBED_PARENT_REFERER,
  Origin: "https://embed.smashystream.com",
};

function callTimeoutMs() {
  return Number(process.env.STREAMX_ANYEMBED_TIMEOUT_MS) || 30000;
}

export function isAnyEmbedDisabled() {
  return process.env.STREAMX_DISABLE_ANYEMBED === "1";
}

// ── Session bootstrap (attest → session), cached ~upstream expiry ────────────
let sessionCache = null; // { token, signKey, proxyToken, proxyExp, expMs }

export async function bootstrapAnyEmbedSession(now = Date.now()) {
  if (sessionCache && now < sessionCache.expMs) return sessionCache;
  const attestRes = await fetch(`${ANYEMBED_API_URL}/api/v1/embed-attest`, {
    headers: { ...anyembedHeaders, "x-embed-parent-referrer": encodeURIComponent(EMBED_PARENT_REFERER) },
    signal: AbortSignal.timeout(Math.min(callTimeoutMs(), 12000)),
  });
  if (!attestRes.ok) {
    throw new ExtensionError("UPSTREAM_ERROR", `anyembed attest endpoint returned ${attestRes.status}`);
  }
  const attest = await attestRes.json().catch(() => null);
  if (!attest?.nonce) {
    throw new ExtensionError("UPSTREAM_ERROR", "anyembed attest endpoint did not issue a nonce");
  }
  const sessionRes = await fetch(`${ANYEMBED_API_URL}/api/v1/session`, {
    headers: {
      ...anyembedHeaders,
      "x-embed-attest": String(attest.nonce),
      "x-embed-parent-referrer": encodeURIComponent(EMBED_PARENT_REFERER),
    },
    signal: AbortSignal.timeout(Math.min(callTimeoutMs(), 12000)),
  });
  if (!sessionRes.ok) {
    throw new ExtensionError("UPSTREAM_ERROR", `anyembed session endpoint returned ${sessionRes.status}`);
  }
  const session = await sessionRes.json().catch(() => null);
  if (!session?.token || !session?.stream_sign_key) {
    throw new ExtensionError(
      "UPSTREAM_ERROR",
      "anyembed session endpoint did not return token/stream_sign_key (auth contract drift?)"
    );
  }
  const nowMs = Date.now();
  sessionCache = {
    token: String(session.token),
    signKey: String(session.stream_sign_key),
    proxyToken: session.proxy_token != null ? String(session.proxy_token) : "",
    proxyExp: session.proxy_exp != null ? Number(session.proxy_exp) : 0,
    expMs: nowMs + Number(session.expires_in || 600) * 1000 - 5_000,
  };
  return sessionCache;
}

export function _resetAnyEmbedSession() {
  sessionCache = null;
}

// ── Request signing (verified against the shipped embed bundle) ──────────────
export function signAnyEmbedHeaders(pathname, signKey, token, { ts, nonce } = {}) {
  const timestamp = ts ?? Math.floor(Date.now() / 1000).toString();
  const uuid = nonce ?? crypto.randomUUID();
  const message = `${timestamp}:${pathname}:${uuid}`;
  const signature = crypto.createHmac("sha256", signKey).update(message).digest("hex");
  return {
    "x-session-token": token,
    "x-anyembed-timestamp": timestamp,
    "x-anyembed-nonce": uuid,
    "x-anyembed-signature": signature,
  };
}

// ── Proxy-envelope minting ───────────────────────────────────────────────────
// Wraps an upstream stream URL into the AnyEmbed relay envelope. The result is
// exactly what their embed player feeds hls.js — and is recognised by the
// CineJoy media relay as a trusted envelope for manifest re-nesting.
export function mintAnyEmbedProxyUrl(streamUrl, streamHeaders = {}, proxyToken, proxyExp) {
  const inner = new URL(streamUrl);
  const envelope = new URL(`${ANYEMBED_API_URL}/api/proxy`);
  envelope.searchParams.set("url", streamUrl);
  if (streamHeaders && Object.keys(streamHeaders).length > 0) {
    envelope.searchParams.set("headers", JSON.stringify(streamHeaders));
  }
  envelope.searchParams.set("origin", inner.origin);
  envelope.searchParams.set("referer", `https://${inner.host}/`);
  envelope.searchParams.set("token", String(proxyToken));
  envelope.searchParams.set("exp", String(proxyExp));
  const minted = envelope.toString();
  if (!isAnyEmbedProxyEnvelope(new URL(minted))) {
    throw new ExtensionError("ENGINE_MALFORMED_RESPONSE", "anyembed engine minted an unrecognised proxy envelope");
  }
  return minted;
}

// ── Language detection (display-only, never affects identity) ────────────────
// Multi-language fact for Indian/regional titles: the aggregator's providers
// carry per-title languages inside their media paths (e.g. Dahmer-style file
// servers upload "Movie.Name.Tamil.2024.1080p.WEB-DL.mkv" under the movie's
// folder), while playlist-blob pipelines (/pl/<blob>) embed no language marker.
// We surface the language ONLY when it is determinable from the source path —
// we never fabricate a language for unlabeled streams (honest-failure rule).
const LANGUAGE_TOKENS = [
  ["hindi", "Hindi"],
  ["tamil", "Tamil"],
  ["telugu", "Telugu"],
  ["malayalam", "Malayalam"],
  ["kannada", "Kannada"],
  ["marathi", "Marathi"],
  ["bengali", "Bengali"],
  ["gujarati", "Gujarati"],
  ["punjabi", "Punjabi"],
  ["bangla", "Bengali"],
  ["english", "English"],
  ["eng", "English"],
];

export function detectLanguageFromMediaPath(rawUrl) {
  let decoded = String(rawUrl);
  try {
    // One or two decode passes: relay URLs carry their target once-encoded
    // (bulk?u=https%3A%2F%2F…), minted envelopes may wrap them double-encoded.
    for (let i = 0; i < 2; i++) {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    }
  } catch {
    // tolerate malformed escapes; keep what we decoded so far
  }
  // Token-scan only the last path segment (the media file name), so markers
  // like `origin=...`/host names cannot trip a false match.
  const fileName = decoded.split("/").filter(Boolean).pop() || "";
  const fileBase = fileName.toLowerCase().replace(/\.(mkv|mp4|webm|m3u8|avi|ts)$/i, "");
  for (const [token, label] of LANGUAGE_TOKENS) {
    // A language marker is a whole token: surrounded by start, separators
    // (., -, _, space) or the end — "2FTamil." or "-Telugu-" match;
    // "Hyderabad" or "termine" must not.
    const re = new RegExp(`(^|[^a-z])${token}(?=$|[^a-z])`, "i");
    if (re.test(fileBase)) return label;
  }
  return null;
}

// ── Source extraction ────────────────────────────────────────────────────────
// Only genuine direct media (HLS/MP4) served through their relay envelope is
// returned. iframe/embed-format streams are third-party player pages — never
// relay them (release-blocking rule: embed URLs must not feed <video>/HLS).
function extractAnyEmbedSources(streamResponse, proxyToken, proxyExp) {
  const sources = [];
  const subtitles = [];
  const seenSubUrls = new Set();

  const rawSources = Array.isArray(streamResponse?.sources) ? streamResponse.sources : [];
  for (const src of rawSources) {
    const streams = Array.isArray(src?.streams) ? src.streams : [];
    for (const st of streams) {
      if (!st?.url) continue;
      const format = String(st.format || "").toLowerCase();
      if (format === "iframe" || format === "embed") continue;
      let parsedUrl = null;
      try {
        parsedUrl = new URL(String(st.url));
      } catch (e) {
        continue;
      }
      const path = parsedUrl.pathname.toLowerCase();
      // Relay-style wrappers (observed: Dahmer "movies" file server —
      // /bulk?u=<url-encoded direct file>) carry the real media extension
      // inside an encoded query parameter, not in the wrapper path.
      const relayTargetExt = (() => {
        for (const v of parsedUrl.searchParams.values()) {
          let dec = v;
          try { dec = decodeURIComponent(v); } catch { /* keep raw */ }
          const m = dec.match(/\.(m3u8|mp4|webm|mkv)(?=[?#]|$)/i);
          if (m) return m[1].toLowerCase();
        }
        return null;
      })();
      const isMediaFile =
        /\.(m3u8|mp4|webm|mkv)(?=[?#]|$)/i.test(parsedUrl.pathname) ||
        relayTargetExt !== null ||
        /\/pl?\//.test(path); // AnyEmbed guesses extensionless blob paths (/pl/<blob>)
      if (!isMediaFile) continue;

      // Their embed only plays proxy-relayable streams; a "direct" Url on the
      // upstream media host is CF-gated for server deployments and only
      // reachable through their envelope.
      const proxyable = st.requires_proxy === true || ["full", "headers_only"].includes(String(st.proxy_mode || ""));
      if (!proxyable) continue;

      const type =
        path.endsWith(".m3u8") || relayTargetExt === "m3u8"
          ? StreamFormat.HLS
          : path.endsWith(".webm") || relayTargetExt === "webm"
            ? StreamFormat.WEBM
            : path.endsWith(".mp4") || relayTargetExt === "mp4" || relayTargetExt === "mkv"
              ? StreamFormat.MP4 // direct file (Dahmer-style relays: mkv/mp4 served progressively)
              : /\/pl?\//.test(path)
                ? StreamFormat.HLS // extensionless playlist blob (/pl/<gzip-blob>) — verified serving application/vnd.apple.mpegurl
                : StreamFormat.MP4;
      sources.push({
        url: mintAnyEmbedProxyUrl(String(st.url), st.headers || {}, proxyToken, proxyExp),
        // NOTE: `url` above is the minted envelope; keep raw type for clarity.
        rawUrl: String(st.url),
        type,
        quality: String(st.quality || "auto").toLowerCase(),
        providerTag: String(src.provider || DEFAULT_PROVIDER),
        // Display-only label; null when the stream carries no language marker.
        language: detectLanguageFromMediaPath(String(st.url)),
      });

      const rawSubs = Array.isArray(st.subtitles) ? st.subtitles : [];
      for (const sub of rawSubs) {
        if (!sub?.url) continue;
        const url = String(sub.url);
        if (seenSubUrls.has(url)) continue;
        seenSubUrls.add(url);
        const lang = String(sub.language || "").trim();
        subtitles.push({
          label: String(sub.label || lang || "Subtitles"),
          srclang: /^[a-z]{2,3}(-[a-z0-9-]+)?$/i.test(lang) ? lang.toLowerCase() : "und",
          src: url,
          kind: "subtitles",
          default: false,
        });
      }
    }
  }

  sources.sort((a, b) => (parseInt(b.quality, 10) || 0) - (parseInt(a.quality, 10) || 0));
  if (sources.length === 0) {
    throw new ExtensionError(
      "NO_DIRECT_SOURCE",
      "anyembed engine: upstream answered but offered no relatable direct media stream (embed-only/unknown formats are not direct sources)"
    );
  }
  return { sources, subtitles };
}

// ── Result cache ─────────────────────────────────────────────────────────────
// TTL is bounded by BOTH our house ceiling (55min, mirrors the other engines)
// AND the upstream proxy-token expiry (minus a safety margin), because every
// minted envelope embeds their session-scoped token/exp pair. Replaying an
// expired envelope was the CinePro-class "stuck loading" bug — never do it.
const ENGINE_CACHE_TTL_MS = 55 * 60 * 1000;
const PROXY_EXPIRY_MARGIN_MS = 2 * 60 * 1000;
const MISS_CACHE_TTL_MS = 5 * 60 * 1000; // approved: quickly re-probe for newly added titles
// Upstream-throttle cooldown: the API burst-rate-limits (observed 429s with a
// ~60s cooldown window when many resolves happen back-to-back). After an
// UPSTREAM_ERROR, serve the honest miss card from cache for this window only
// — enough to stop a 429 spiral (each rethrow would re-hit upstream), short
// enough that user retries recover quickly.
const UPSTREAM_ERROR_CACHE_TTL_MS = 90 * 1000;

const resolveCache = new Map(); // cacheKey → { result, at, expMs, miss }

export function _resetAnyEmbedCache() {
  resolveCache.clear();
}

function cacheTtlFor(entry) {
  if (entry && entry.error) return UPSTREAM_ERROR_CACHE_TTL_MS;
  if (entry && entry.miss) return MISS_CACHE_TTL_MS;
  const upstreamExpiry = entry && entry.expMs ? entry.expMs - PROXY_EXPIRY_MARGIN_MS - Date.now() : Infinity;
  return Math.max(0, Math.min(ENGINE_CACHE_TTL_MS, upstreamExpiry));
}

// Test hooks: tests inject synthetic upstream callers instead of hitting the
// real AnyEmbed API. Never used by production code paths.
let _upstreamStreamOverride = null;
export function _setAnyEmbedStreamOverride(fn) {
  _upstreamStreamOverride = fn; // fn(tmdbId, mediaType, season, episode) → { status, json }
}
export function _resetAnyEmbedStreamOverride() {
  _upstreamStreamOverride = null;
}

// ── Upstream call ────────────────────────────────────────────────────────────
export function buildStreamPath(tmdbId) {
  return `/api/v1/stream/${encodeURIComponent(String(tmdbId))}`;
}

async function callUpstreamStream(tmdbId, mediaType, season, episode, forceRefresh) {
  const pathname = buildStreamPath(tmdbId);
  const params = new URLSearchParams({ force_provider: DEFAULT_PROVIDER });
  // Preserve request identity: season/episode are NEVER defaulted — a TV
  // request carries the exact requested (season, episode) or nothing.
  if (mediaType === "tv") {
    params.set("is_tv", "true");
    params.set("season", String(Number(season)));
    params.set("episode", String(Number(episode)));
  }
  const url = `${ANYEMBED_API_URL}${pathname}?${params.toString()}`;

  const session = await bootstrapAnyEmbedSession();
  const headers = { ...anyembedHeaders, ...signAnyEmbedHeaders(pathname, session.signKey, session.token) };

  // Transient-failure handling: rapid successive resolves trip their API's
  // rate limiter (observed 429s under a burst of title probes). One short
  // retry honoring Retry-After keeps a single throttle from shaping an
  // UPSTREAM_ERROR for a title that would resolve 2 seconds later.
  const MAX_ATTEMPTS = 2;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let res;
    try {
      res = await fetch(url, { headers, signal: AbortSignal.timeout(callTimeoutMs()) });
    } catch (err) {
      if (err && (err.name === "TimeoutError" || err.name === "AbortError")) {
        throw new ExtensionError(
          "UPSTREAM_ERROR",
          `anyembed stream API did not answer within ${callTimeoutMs()}ms for ${mediaType}:${tmdbId} (aborted)`
        );
      }
      if (attempt === MAX_ATTEMPTS) {
        throw new ExtensionError("UPSTREAM_ERROR", `anyembed stream API unreachable: ${err.message}`);
      }
      await new Promise((r) => setTimeout(r, 1500).catch(() => {}));
      continue;
    }
    if (res.ok) {
      const data = await res.json().catch(() => {
        throw new ExtensionError("ENGINE_MALFORMED_RESPONSE", "anyembed engine could not parse the stream API response body");
      });
      return { data, session };
    }
    if (attempt === MAX_ATTEMPTS) {
      throw new ExtensionError("UPSTREAM_ERROR", `anyembed stream API returned ${res.status} for ${mediaType}:${tmdbId}`);
    }
    // 429 (and other transient statuses): wait the server-asked interval
    // (Retry-After, sans a safety margin) or a short default and re-sign.
    const retryAfter = Number(res.headers.get("retry-after")) || 1.5;
    res = null;
    await new Promise((r) => setTimeout(r, Math.min(retryAfter * 1000, 5000)));
  }
  throw new ExtensionError("UPSTREAM_ERROR", `anyembed stream API unresolved for ${mediaType}:${tmdbId}`);
}

// ── Honest failure card (identical contract to the other engines) ────────────
function buildNoDirectFailure(mediaType, tmdbId, code, message) {
  return {
    success: false,
    media: { type: mediaType, tmdbId: String(tmdbId) },
    provider: "anyembed-direct",
    providerName: "AnyEmbed Direct Engine",
    playbackType: PlaybackType.EMBED,
    title: "",
    error: code,
    message,
    sources: [],
    subtitles: [],
    audioTracks: [],
    availableEmbedProviders: [
      { key: "nxsha", label: "Moobies (Nxsha)", recommended: true },
      { key: "cinesrc", label: "CineSrc", recommended: true },
      { key: "vidlink", label: "VidLink Pro", recommended: true },
      { key: "vidcore", label: "VidCore", recommended: true },
    ],
  };
}

// ── Resolver ─────────────────────────────────────────────────────────────────
export class AnyEmbedStreamEngineResolver extends ExtensionProvider {
  constructor() {
    super({
      id: "anyembed-direct",
      name: "AnyEmbed Direct Engine",
      version: "1.0.0",
      description:
        "CineJoy second-stage Direct Stream resolver backed by the AnyEmbed aggregator (api.anyembed.xyz, the upstream of SmashyStream). Attest/session-signed stream resolution with per-episode endpoint identity; returns HLS/MP4 sources relayed through AnyEmbed's public proxy envelope and CineJoy's media proxy.",
      supportedTypes: [ContentType.MOVIE, ContentType.TV],
      timeoutMs: 45000,
      enabled: true,
    });
  }

  async resolveSources(id, options = {}) {
    return this.executeWithTimeout(async () => {
      const tmdbId = String(id ?? "").trim();
      if (!tmdbId) {
        throw new ExtensionError("INVALID_PARAMETERS", "Missing TMDB id for anyembed engine resolution");
      }
      const mediaType = String(options.mediaType || "movie").toLowerCase();
      if (!["movie", "tv"].includes(mediaType)) {
        throw new ExtensionError(
          "UNSUPPORTED_MEDIA_TYPE",
          `anyembed engine does not support media type '${mediaType}' (only movie/tv). Use the Embedded Stream providers for this content.`
        );
      }
      const season = options.season !== undefined && options.season !== null ? Number(options.season) : null;
      const episode = options.episode !== undefined && options.episode !== null ? Number(options.episode) : null;
      const title = options.title || "";

      if (isAnyEmbedDisabled()) {
        throw new ExtensionError("ENGINE_DISABLED", "anyembed engine is disabled by configuration (STREAMX_DISABLE_ANYEMBED=1)");
      }

      // Identity gate: TV requests must be fully qualified (season AND
      // episode, positive integers); the upstream TV endpoint is keyed by
      // (id, season, episode) so returned sources can only belong to the
      // requested episode. Movies pass no season/episode at all.
      if (mediaType === "tv" && (!season || !episode || season < 1 || episode < 1)) {
        throw new ExtensionError(
          "INVALID_PARAMETERS",
          `anyembed engine TV request requires positive integers for season and episode ` +
            `(received season=${season}, episode=${episode})`
        );
      }

      const cacheKey = `${mediaType}:${tmdbId}:${mediaType === "tv" ? `${season}:${episode}` : "-"}`;
      if (!forceRefreshCheck(options)) {
        const cached = resolveCache.get(cacheKey);
        if (cached && Date.now() - cached.at < cacheTtlFor(cached)) {
          return cached.result;
        }
      }
      // forceRefresh (frontend retry / server switch): skip the cache read so
      // a burnt or expired envelope is re-minted with a fresh session.

      let payload;
      try {
        if (_upstreamStreamOverride) {
          // Test path: resolve through the injected caller; deliberately skips
          // the upstream but exercises the same normalisation/cache contract.
          payload = await _upstreamStreamOverride(tmdbId, mediaType, season, episode);
          if (payload === null || payload === undefined) {
            // Honest miss replication
            resolveCache.set(cacheKey, { result: buildNoDirectFailure(mediaType, tmdbId, "NO_DIRECT_SOURCE", "test-miss"), at: Date.now(), miss: true });
            return buildNoDirectFailure(mediaType, tmdbId, "NO_DIRECT_SOURCE", "test-miss");
          }
        } else {
          payload = await callUpstreamStream(tmdbId, mediaType, season, episode, Boolean(options.forceRefresh));
        }
      } catch (err) {
        if (err.code === "UPSTREAM_ERROR" || err.code === "ENGINE_MALFORMED_RESPONSE" || err.code === "ENGINE_DISABLED") {
          // Soft, honest outcome (upstream throttle/unreachable/malformed):
          // same card shape as an empty scrape — the embedding partners remain
          // available. Briefly cached so a burst of retries cannot turn into
          // an upstream 429 spiral; forceRefresh bypasses the cache read.
          const fail = buildNoDirectFailure(mediaType, tmdbId, "NO_DIRECT_SOURCE", err.message);
          if (err.code !== "ENGINE_DISABLED") {
            resolveCache.set(cacheKey, { result: fail, at: Date.now(), error: true });
          }
          return fail;
        }
        throw err;
      }
      const { data, session } = payload;

      // Content identity echo: their movie endpoint is keyed only by tmdbId,
      // the TV endpoint by (id, season, episode) — both verified probing. If
      // the upstream reports a success flag at all it must be truthy.
      if (data && typeof data === "object" && data.success === false) {
        const fail = buildNoDirectFailure(
          mediaType,
          tmdbId,
          "NO_DIRECT_SOURCE",
          `anyembed engine: upstream reported no source for ${mediaType}:${tmdbId}` +
            (mediaType === "tv" ? ` S${season}E${episode}` : "")
        );
        resolveCache.set(cacheKey, { result: fail, at: Date.now(), miss: true });
        return fail;
      }

      let extracted;
      try {
        const proxyToken = data?.proxy_token != null ? data.proxy_token : (session ? session.proxyToken : "");
        const proxyExp = data?.proxy_exp != null ? data.proxy_exp : (session ? session.proxyExp : 0);
        extracted = extractAnyEmbedSources(data, proxyToken, proxyExp);
      } catch (err) {
        if (err.code === "NO_DIRECT_SOURCE") {
          const fail = buildNoDirectFailure(
            mediaType,
            tmdbId,
            err.code,
            err.message +
              ` for ${mediaType}:${tmdbId}` +
              (mediaType === "tv" ? ` S${season}E${episode}` : "")
          );
          resolveCache.set(cacheKey, { result: fail, at: Date.now(), miss: true });
          return fail;
        }
        throw err;
      }

      const seasonEcho = mediaType === "tv" ? season : null;
      const episodeEcho = mediaType === "tv" ? episode : null;
      const expMs =
        (data?.proxy_exp != null ? Number(data.proxy_exp) * 1000 : 0) ||
        (session ? session.expMs - 5_000 : 0);

      const normalized = createNormalizedPlaybackResult({
        providerId: this.id,
        playbackType: PlaybackType.DIRECT,
        mediaId: tmdbId,
        title: title || String(data?.title || ""),
        season: seasonEcho,
        episode: episodeEcho,
        sources: extracted.sources.map((src) => ({
          url: src.url, // minted AnyEmbed relay envelope; the frontend wraps it via /api/extensions/proxy
          type: src.type,
          quality: src.quality === "auto" ? "auto" : `${String(src.quality).replace(/p$/, "")}p`,
          renditions: extracted.sources.map((s) => (s.quality || "auto")),
          // Display-only language label (e.g. "Tamil") when the source path
          // carries one; the frontend shows it in the server switch menu.
          language: src.language || null,
          // Their segment responses constrain CORS to https://anyembed.xyz
          // (verified), so browser-side direct loads fail — relay through the
          // CineJoy media proxy, which re-nests the envelope's manifests.
          requiresProxy: true,
          headers: {}, // per-stream headers travel within the envelope query
        })),
        subtitles: extracted.subtitles,
        audioTracks: [],
        refererRequired: false,
        embedUrl: null,
        sandboxPolicy: null,
        capabilities: {
          supportsDirectPlayback: true,
          supportsEmbedPlayback: false,
          supportsQualitySelection: extracted.sources.length > 1,
          supportsSubtitles: extracted.subtitles.length > 0,
        },
      });

      const result = {
        success: true,
        media: {
          type: mediaType,
          tmdbId: tmdbId,
          season: seasonEcho,
          episode: episodeEcho,
        },
        provider: this.id,
        providerName: this.name,
        playbackType: PlaybackType.DIRECT,
        title: title || String(data?.title || ""),
        fallbackFor: "movie-scraper", // telemetry: this engine served after a vault miss
        ...normalized,
        capabilities: {
          ...normalized.capabilities,
          supportsAudioSelection: false,
        },
      };
      resolveCache.set(cacheKey, { result, at: Date.now(), expMs });
      return result;
    });
  }

  async checkHealth() {
    const started = Date.now();
    try {
      if (isAnyEmbedDisabled()) {
        return { ok: false, latencyMs: 0, message: "disabled via STREAMX_DISABLE_ANYEMBED=1" };
      }
      const session = await bootstrapAnyEmbedSession();
      return {
        ok: Boolean(session.token && session.signKey),
        latencyMs: Date.now() - started,
        message: "anyembed attest/session pipeline online",
      };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - started, message: err.message };
    }
  }
}

function forceRefreshCheck(options) {
  return Boolean(options && options.forceRefresh);
}

export const anyEmbedStreamEngineResolver = new AnyEmbedStreamEngineResolver();
