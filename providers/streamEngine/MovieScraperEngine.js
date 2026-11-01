// streamx-backend/providers/streamEngine/MovieScraperEngine.js
//
// CineJoy source-discovery adapter for the 4texas4/movie-scraper engine
// (originally based on VidLink vault scripts). Adapted for the
// streamx-backend ExtensionProvider pipeline.
//
// Flow (mirrors movie-scraper /api/index.js, modernised for upstream drift):
//   1. Boot the movie-scraper WASM token engine ("getAdv") once per process.
//   2. Call the vault API:
//        movie → https://vidlink.pro/api/b/movie/{token}
//        tv    → https://vidlink.pro/api/b/tv/{token}/{season}/{episode}
//   3. Parse the CURRENT upstream response schema (verified live 2026-10):
//        stream.type = "file"; stream.deliveryType = "file";
//        stream.qualities { <n>: { type:"mp4", url, se, ep, resourceId, ... } }
//        stream.captions [{ url, language, type:"srt" }]
//        stream.flags e.g. ["cors-allowed"];  stream.TTL: 3600
//      The repository's own code reads data.stream.playlist, which no longer
//      exists upstream; we support it defensively as a legacy HLS format.
//   4. Content identity (release-blocking): for TV every returned file must
//      declare se === requested season && ep === requested episode; for
//      movies se/ep must both be 0. Mismatch → explicit error, never a
//      silent substitute source.
//   5. Normalised into CineJoy's existing playback schema so the existing
//      UniversalPlayer, source selector and UI render as with the previous
//      direct resolvers.
//
// Playback mechanics (verified by live probes, 2026-10):
//   - Signed MP4 URLs on the media CDN work with NO special headers
//     (bare fetch → HTTP 206, content-type video/mp4, ftyp magic bytes).
//     The browser <video> can load them directly; no server proxy needed.
//   - Captions CDN sends access-control-allow-origin: * and serves SRT
//     (the frontend converts SRT → WebVTT; <track> cannot render SRT).
//   - CDN enforces rate limiting (429) with a short cooldown under probing;
//     the resolution result is cached for 55 minutes (upstream TTL is 3600s)
//     to keep request volume minimal.
//   - api.themoviedb.org TLS is blocked on this dev network, but the vault
//     API itself is reachable — discovery does not depend on TMDB.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { ExtensionProvider, ExtensionError } from "../extensionSystem/ExtensionContract.js";
import {
  ContentType,
  PlaybackType,
  StreamFormat,
  createNormalizedPlaybackResult,
} from "../extensionSystem/NormalizedPlaybackSchema.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const nodeRequire = createRequire(import.meta.url);

// Test hook: tests inject a synthetic upstream caller instead of hitting the
// real vault API. Never used by production code paths.
let _upstreamCallerOverride = null;
export function _setUpstreamCallerOverride(fn) {
  _upstreamCallerOverride = fn;
}

// ── Engine constants (mirrors movie-scraper /api/index.js) ──────────────
const vidlinkHeaders = {
  Referer: "https://vidlink.pro/",
  Origin: "https://vidlink.pro",
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124",
};

// ── Bootstrap the movie-scraper WASM token engine exactly once ──────────
function boot_getAdv() {
  // Shim globals the Go-WASM runtime expects (same as movie-scraper bootWasm()).
  globalThis.window = globalThis;
  globalThis.self = globalThis;
  globalThis.document = {
    createElement: () => ({}),
    body: { appendChild: () => {} },
  };

  const sodium = nodeRequire("libsodium-wrappers");

  return (async () => {
    await sodium.ready;
    globalThis.sodium = sodium;

    // api/script.js of the repository defines globalThis.Dm — the Go WASM
    // syscall bridge — and the getAdv token generator lives inside fu.wasm.
    const script = fs.readFileSync(path.join(__dirname, "vidlink-wasm-script.js"), "utf8");
    (0, eval)(script);

    const DmClass = globalThis.Dm;
    if (!DmClass) {
      throw new Error("movie-scraper engine: Dm bridge not defined by vidlink-wasm-script.js");
    }

    const go = new DmClass();
    const wasmBuf = fs.readFileSync(path.join(__dirname, "fu.wasm"));
    const { instance } = await WebAssembly.instantiate(wasmBuf, go.importObject);
    go.run(instance);

    // The Go runtime publishes globalThis.getAdv after boot; give it a
    // moment, exactly as movie-scraper's own bootWasm() does.
    await new Promise((r) => setTimeout(r, 600));
    if (typeof globalThis.getAdv !== "function") {
      throw new Error("movie-scraper engine boot incomplete: getAdv not found after WASM boot");
    }
    console.log("[MovieScraperEngine] WASM token engine booted (getAdv ready)");
    return globalThis.getAdv;
  })();
}

// Lazy singleton boot, one per process, retryable on failure.
let getAdvPromise = null;
async function getAdvAsync() {
  if (!getAdvPromise) {
    getAdvPromise = boot_getAdv().catch((err) => {
      getAdvPromise = null; // allow a retry on the next request
      throw err;
    });
  }
  return getAdvPromise;
}

// ── Result cache (mirrors the serverless warm-invocation cache) ──────────
const resolveCache = new Map(); // key → { data, at }
// Approved cache TTLs — resolved upside-down for lint clarity. Approved miss-cache
// policy: when the vault reports no source for a title (upstream mints a `null`
// body), cache that miss for only 5 minutes so the user's "Retry Direct Resolution"
// (`onRetry`) picks up newly added vault content quickly, while real hits keep the
// full 55-minute TTL.
const ENGINE_CACHE_TTL_MS = 55 * 60 * 1000; // upstream stream.TTL is 3600s; we reuse results for 55 min
const MISS_CACHE_TTL_MS = 5 * 60 * 1000;

// Vault fetch budget. Live probes (2026-10) put normal vault responses at
// 250–1100 ms; anything still hanging after this is a stalled upstream (RST-
// drained socket) that must be abandoned explicitly — an unbounded fetch once
// dragged a regional-title resolve past the registry's own engine timeout and
// left the client spinning. Env override keeps it testable.
const VAULT_FETCH_TIMEOUT_MS = () =>
  Number(process.env.STREAMX_VAULT_TIMEOUT_MS) || 12000;

// ── Raw upstream invocation (faithful to movie-scraper getStream) ────────
async function resolveUpstreamVault(tmdbId, mediaType, season = null, episode = null, forceRefresh = false) {
  if (!tmdbId) {
    throw new ExtensionError("INVALID_PARAMETERS", "movie-scraper engine requires a TMDB id");
  }
  if (!["movie", "tv"].includes(mediaType)) {
    throw new ExtensionError(
      "UNSUPPORTED_MEDIA_TYPE",
      `movie-scraper engine does not support media type '${mediaType}' (only movie/tv)`
    );
  }
  if (mediaType === "tv" && (!season || !episode || Number(season) < 1 || Number(episode) < 1)) {
    throw new ExtensionError(
      "INVALID_PARAMETERS",
      `movie-scraper engine TV request requires positive integers for season and episode ` +
        `(received season=${season}, episode=${episode})`
    );
  }

  const cacheKey = `${mediaType}:${tmdbId}:${mediaType === "tv" ? `${season}:${episode}` : "-"}`;
  if (!forceRefresh) {
    const cached = resolveCache.get(cacheKey);
    const MISSED_VAULT = !cached || !cached.data;
    const ttl = MISSED_VAULT ? MISS_CACHE_TTL_MS : ENGINE_CACHE_TTL_MS;
    if (cached && Date.now() - cached.at < ttl) {
      return cached.data;
    }
  }
  // forceRefresh (frontend retry / server switch): skip the cache read;
  // the vault mints a fresh signed token on every call, which re-mints the
  // burnt/throttled URL. Fresh result overwrites the cache entry below.

  if (_upstreamCallerOverride) {
    // Test path: resolve through the injected caller; deliberately skips the cache.
    return _upstreamCallerOverride(tmdbId, mediaType, season, episode);
  }

  const getAdv = await getAdvAsync();
  const token = getAdv(String(tmdbId));
  if (!token) {
    throw new ExtensionError(
      "ENGINE_NO_TOKEN",
      `movie-scraper engine failed to generate a vault token for the TMDB id ${tmdbId}`
    );
  }

  // movie-scraper getStream(): never append season/episode for movies, and
  // ALWAYS include both for TV (no defaults). Preserves request identity.
  const apiUrl =
    mediaType === "tv"
      ? `https://vidlink.pro/api/b/tv/${token}/${Number(season)}/${Number(episode)}?multiLang=0`
      : `https://vidlink.pro/api/b/movie/${token}?multiLang=0`;

  let res;
  try {
    res = await fetch(apiUrl, {
      headers: vidlinkHeaders,
      signal: AbortSignal.timeout(VAULT_FETCH_TIMEOUT_MS()),
    });
  } catch (err) {
    if (err && (err.name === "TimeoutError" || err.name === "AbortError")) {
      throw new ExtensionError(
        "UPSTREAM_ERROR",
        `vidlink vault API did not answer within ${VAULT_FETCH_TIMEOUT_MS()}ms for ${mediaType}:${tmdbId} (aborted)`
      );
    }
    throw new ExtensionError("UPSTREAM_ERROR", `vidlink vault API unreachable: ${err.message}`);
  }
  if (!res.ok) {
    throw new ExtensionError(
      "UPSTREAM_ERROR",
      `vidlink vault API returned ${res.status} for ${mediaType}:${tmdbId}`
    );
  }

  const data = await res.json().catch(() => {
    throw new ExtensionError(
      "ENGINE_MALFORMED_RESPONSE",
      "movie-scraper engine could not parse the vault API response body"
    );
  });
  resolveCache.set(cacheKey, { data, at: Date.now() });
  return data;
}

// ── Upstream "qualities" map handling ─────────────────────────────────────
// Verified upstream quality keys are numeric strings: "360", "480", "720", "1080".
const KNOWN_QUALITY_KEYS = ["1080", "720", "480", "360"];

function extractStream(data) {
  const stream = data?.stream;
  if (!stream) {
    // Verified upstream behaviour for non-existent titles/episodes (e.g. S9:E99
    // of Breaking Bad): the body is a bare JSON `null` → no stream object.
    throw new ExtensionError(
      "NO_DIRECT_SOURCE",
      "movie-scraper engine: upstream has no stream for this title"
    );
  }

  const subtitles = [];

  // Legacy movie-scraper flow (forward-compat if upstream returns playlists again).
  if (stream.playlist) {
    if (stream.captions) parseCaptions(stream.captions, subtitles);
    return {
      sourceType: StreamFormat.HLS,
      sources: [{ url: String(stream.playlist), type: StreamFormat.HLS, quality: "auto", se: 0, ep: 0 }],
      subtitles,
    };
  }

  // Modern upstream schema (verified live on 2026-10).
  const qualities = stream.qualities;
  if (!qualities || typeof qualities !== "object" || Object.keys(qualities).length === 0) {
    throw new ExtensionError(
      "ENGINE_MALFORMED_RESPONSE",
      "movie-scraper engine: stream payload contains neither 'qualities' nor 'playlist' (malformed upstream response)"
    );
  }

  const sourceEntries = [];
  let nonMediaEntries = 0;
  for (const [qualityKey, q] of Object.entries(qualities)) {
    if (!q || typeof q !== "object" || !q.url) continue;
    const name = String(qualityKey).toLowerCase().replace(/p$/, "");
    if (!KNOWN_QUALITY_KEYS.includes(name)) continue; // only well-known numeric qualities

    // Only genuine media files (direct MP4/HLS/WebM) may flow to the
    // custom player. Third-party player pages and unparsable URLs are NOT
    // direct media — they are skipped here so a source array can never
    // carry an iframe URL.
    let parsedUrl = null;
    try {
      parsedUrl = new URL(String(q.url));
    } catch (e) {
      nonMediaEntries++;
      continue;
    }
    const mediaPath = parsedUrl.pathname.toLowerCase();
    const isMediaFile =
      mediaPath.endsWith(".mp4") ||
      mediaPath.endsWith(".m3u8") ||
      mediaPath.endsWith(".webm") ||
      parsedUrl.search.toLowerCase().includes(".mp4") ||
      parsedUrl.search.toLowerCase().includes(".m3u8");
    if (!isMediaFile) {
      nonMediaEntries++;
      continue;
    }

    sourceEntries.push({
      quality: name,
      type: String(q.type || "mp4").toLowerCase(),
      url: String(q.url),
      se: Number(q.se ?? 0),
      ep: Number(q.ep ?? 0),
      resourceId: String(q.resourceId ?? ""),
      codecName: String(q.codecName ?? ""),
      size: String(q.size ?? ""),
    });
  }
  if (sourceEntries.length === 0) {
    if (nonMediaEntries > 0) {
      // Upstream only offered non-media (e.g. third-party player page) URLs.
      throw new ExtensionError(
        "UNSUPPORTED_SOURCE_FORMAT",
        "movie-scraper engine: upstream returned no direct media files (third-party player pages are not direct sources)"
      );
    }
    throw new ExtensionError(
      "ENGINE_MALFORMED_RESPONSE",
      "movie-scraper engine: qualities map had no usable, well-known entries"
    );
  }

  // Quality-prioritise descending (1080 > 720 > 480 > 360)
  sourceEntries.sort((a, b) => (parseInt(b.quality, 10) || 0) - (parseInt(a.quality, 10) || 0));

  if (stream.captions) parseCaptions(stream.captions, subtitles);
  return { sourceType: StreamFormat.MP4, sources: sourceEntries, subtitles };
}

// ── Captions mapper (upstream serves signed SRT; language is the label) ──
function parseCaptions(upstreamCaptions, sink) {
  if (!Array.isArray(upstreamCaptions)) return;
  for (const cap of upstreamCaptions) {
    if (!cap || !cap.url) continue;
    sink.push({
      label: String(cap.language || "Subtitles"),
      srclang: "und", // upstream labels are display names, not ISO codes
      src: String(cap.url),
      kind: "subtitles",
      default: false,
    });
  }
}

// Honest failure shape — same as DirectMediaResolver's NO_DIRECT_SOURCE card,
// so the frontend renders its existing static embed-partners grid.
function buildNoDirectFailure(mediaType, tmdbId, code, message) {
  return {
    success: false,
    media: { type: mediaType, tmdbId: String(tmdbId) },
    provider: "movie-scraper",
    providerName: "Movie Scraper Engine",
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

export class MovieScraperEngineResolver extends ExtensionProvider {
  constructor() {
    super({
      id: "movie-scraper",
      name: "Movie Scraper Engine",
      version: "1.0.0",
      description:
        "CineJoy source-discovery adapter for 4texas4/movie-scraper (VidLink based). Runs the movie-scraper WASM token engine, negotiates the vault API, normalises direct MP4/HLS sources and validates content identity (se/ep).",
      supportedTypes: [ContentType.MOVIE, ContentType.TV],
      timeoutMs: 20000,
      enabled: true,
    });
  }

  async resolveSources(id, options = {}) {
    return this.executeWithTimeout(async () => {
      const tmdbId = String(id ?? "").trim();
      if (!tmdbId) {
        throw new ExtensionError("INVALID_PARAMETERS", "Missing TMDB id for movie-scraper engine resolution");
      }

      const mediaType = String(options.mediaType || "movie").toLowerCase();
      if (!["movie", "tv"].includes(mediaType)) {
        // Honest unsupported-feature failure (e.g. anime): never reuse a
        // movie resolution for other content types.
        throw new ExtensionError(
          "UNSUPPORTED_MEDIA_TYPE",
          `movie-scraper engine does not support media type '${mediaType}' (only movie/tv). Use the Embedded Stream providers for this content.`
        );
      }

      const season = options.season !== undefined && options.season !== null ? Number(options.season) : null;
      const episode = options.episode !== undefined && options.episode !== null ? Number(options.episode) : null;
      const title = options.title || "";

      let extracted, seasonEcho, episodeEcho;
      try {
        const data = await resolveUpstreamVault(tmdbId, mediaType, season, episode, Boolean(options.forceRefresh));
        extracted = extractStream(data);
      } catch (err) {
        // Upstream "has no stream at all" (nonexistent title/episode) is an
        // expected, honest outcome — shape it for the UI instead of a 500.
        if (err.code === "NO_DIRECT_SOURCE") {
          return buildNoDirectFailure(mediaType, tmdbId, err.code, err.message);
        }
        throw err;
      }

      // Content identity enforcement (release-blocking requirement):
      // TV — every file must declare the exact requested se/ep.
      // Movie — every file must declare se=0/ep=0 (not an episode file).
      seasonEcho = mediaType === "tv" ? season : null;
      episodeEcho = mediaType === "tv" ? episode : null;
      const expectedSe = mediaType === "tv" ? Number(season) : 0;
      const expectedEp = mediaType === "tv" ? Number(episode) : 0;
      const mismatched = extracted.sources.filter((src) => src.se !== expectedSe || src.ep !== expectedEp);
      if (mismatched.length > 0) {
        const first = mismatched[0];
        throw new ExtensionError(
          "CONTENT_IDENTITY_MISMATCH",
          `movie-scraper engine: upstream returned file(s) marked se=${first.se}, ep=${first.ep} ` +
            `but the request was for se=${expectedSe}, ep=${expectedEp}`,
          { tmdbId, mediaType, season, episode }
        );
      }

      const normalized = createNormalizedPlaybackResult({
        providerId: this.id,
        playbackType: PlaybackType.DIRECT,
        mediaId: tmdbId,
        title,
        season: seasonEcho,
        episode: episodeEcho,
        sources: extracted.sources.map((src) => ({
          url: src.url,
          type: src.type === "m3u8" || src.type === "hls" ? StreamFormat.HLS : StreamFormat.MP4,
          quality: `${src.quality}p`,
          renditions: extracted.sources.map((s) => `${s.quality}p`),
          headers: {}, // no special request headers needed (verified via curl 206)
          expiresAt: new Date(Date.now() + ENGINE_CACHE_TTL_MS).toISOString(),
          // Upstream flags every quality requiresProxy:true; browser probes
          // confirmed why: the media CDN sends content-disposition:attachment,
          // which Chromium ORB-blocks on direct <video> loads. The frontend
          // wraps such URLs through /api/extensions/proxy.
          requiresProxy: true,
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

      // Shape matching DirectMediaResolver's contract consumed by the
      // registry (direct branch) and the extension controller.
      return {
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
        title,
        ...normalized,
        capabilities: {
          ...normalized.capabilities,
          supportsAudioSelection: false, // single muxed audio track per file (verified)
        },
      };
    });
  }

  async checkHealth() {
    const started = Date.now();
    try {
      await getAdvAsync();
      return { ok: true, latencyMs: Date.now() - started, message: "movie-scraper engine token resolver online" };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - started, message: err.message };
    }
  }
}

export const movieScraperEngineResolver = new MovieScraperEngineResolver();
