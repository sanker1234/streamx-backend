// ── CinePro Direct Fallback Engine ──────────────────────────────────────────
//
// Second Direct Stream engine, added as a RELIABILITY fallback for titles the
// movie-scraper vault does not carry (verified gaps: Interstellar, La La Land,
// Harry Potter, Bāhubali: The Epic — all resolve via CinePro). It runs against
// a locally/privately deployed CinePro Core instance (github.com/cinepro-org/
// core, OMSS-compliant) which fans out across many third-party scrapers in
// parallel and returns normalised HLS/MP4 sources with quality levels,
// per-source audio-track metadata and subtitles.
//
// Design contract (consistent with MovieScraperEngine):
//   • movie/tv only; TV endpoint is keyed by (tmdbId, season, episode) so
//     content identity is enforced by construction — an episode request can
//     never return another episode's source.
//   • Only DIRECT media URLs flow to the player: sources of type "embed"
//     (third-party iframe player pages) are dropped, never relayed.
//   • The OMSS server's own proxy (/v1/proxy?data=...) presents correct
//     per-source headers (Referer/Origin/UA verified inside the data blob) and
//     clean CORS headers (ACAO *, content-disposition: inline — verified via
//     curl). No additional ORB stripping is needed here.
//   • Honest failures per the extension contract: a CinePro outage or an
//     empty scrape is a well-defined NO_DIRECT_SOURCE / UPSTREAM_ERROR, never
//     a silent substitution.
//
// Deployment: run CinePro Core as a sidecar
//   cd research/core && TMDB_API_KEY=<key> PORT=3210 npx tsx src/server.ts
// (or docker run ghcr.io/cinepro-org/core:latest -p 3210:3000)

import { ExtensionProvider, ExtensionError } from "../extensionSystem/ExtensionContract.js";
import {
  ContentType,
  PlaybackType,
  StreamFormat,
  createNormalizedPlaybackResult,
} from "../extensionSystem/NormalizedPlaybackSchema.js";

// Configuration ---------------------------------------------------------------
const CINEPRO_URL = (process.env.CINEPRO_URL || "http://127.0.0.1:3210").replace(/\/+$/, "");
// Public, browser-reachable base for the CinePro proxy. When unset the
// engine emits hosts as returned by the OMSS server (which uses its own
// PUBLIC_URL when configured).
const CINEPRO_PUBLIC_URL = (process.env.CINEPRO_PUBLIC_URL || "").replace(/\/+$/, "");

const SOURCE_CACHE_TTL_MS = 55 * 60 * 1000; // mirrors movie-scraper (upstream OMSS TTL 1h)
const MISS_CACHE_TTL_MS = 5 * 60 * 1000; // approved: quickly re-probe upstream for newly added titles
export const _SOURCE_CACHE_TTL_MS = SOURCE_CACHE_TTL_MS;
export const _MISS_CACHE_TTL_MS = MISS_CACHE_TTL_MS;

const resolveCache = new Map(); // cacheKey → { data, at, miss }

function cacheTtlFor(entry) {
  return entry && entry.miss ? MISS_CACHE_TTL_MS : SOURCE_CACHE_TTL_MS;
}

// Test hook: tests inject a synthetic OMSS client instead of hitting the real
// CinePro instance. Never used by production code paths.
let _omssClientOverride = null;
export function _setOmssClientOverride(fn) {
  _omssClientOverride = fn;
}

// Test/introspection hook: clears the module cache without a process restart.
export function _resetResolveCache() {
  resolveCache.clear();
}

// ── OMSS client ──────────────────────────────────────────────────────────────
async function omssFetchMovie(tmdbId) {
  const res = await fetch(`${CINEPRO_URL}/v1/movies/${encodeURIComponent(String(tmdbId))}`, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(240000), // parallel scrapes of many providers can be slow
  });
  return res;
}

async function omssFetchTv(tmdbId, season, episode) {
  const res = await fetch(
    `${CINEPRO_URL}/v1/tv/${encodeURIComponent(String(tmdbId))}/seasons/${Number(season)}/episodes/${Number(episode)}`,
    { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(240000) }
  );
  return res;
}

/**
 * Query the OMSS server and return the parsed SourceResponse, or `null` when
 * the upstream has no source for the title (honest miss).
 */
async function resolveUpstream(tmdbId, mediaType, season, episode, forceRefresh = false) {
  if (_omssClientOverride) {
    // Test path: resolve through the injected client; deliberately skips the cache.
    return _omssClientOverride(tmdbId, mediaType, season, episode);
  }

  const cacheKey = `${mediaType}:${tmdbId}:${mediaType === "tv" ? `${season}:${episode}` : "-"}`;
  if (!forceRefresh) {
    const cached = resolveCache.get(cacheKey);
    if (cached && Date.now() - cached.at < cacheTtlFor(cached)) {
      return cached.data;
    }
  }
  // forceRefresh (frontend retry / server switch): skip the cache read so a
  // burnt or throttled URL is re-minted; the fresh resolve overwrites the
  // cache entry below.

  let res = null;
  // Transient-failure retry: the sidecar scrapes many providers AND queries
  // TMDB; on this network TMDB fetches flake (ECONNRESET bursts) and slow
  // providers produce INTERNAL_ERROR. One quick retry before caching the
  // miss keeps a single flake from breaking a switch that would succeed 1.5s
  // later.
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      // On force-refresh, ask the OMSS server to re-scrape rather than replay
      // its own 1-hour source cache: the previous responseId identifies the
      // cached scrape, and /v1/refresh remints URLs upstream.
      const prev = forceRefresh ? resolveCache.get(cacheKey) : null;
      const prevResponseId = prev && prev.data && prev.data.responseId;
      const url = prevResponseId
        ? `${CINEPRO_URL}/v1/refresh/${encodeURIComponent(String(prevResponseId))}`
        : (mediaType === "tv"
          ? `${CINEPRO_URL}/v1/tv/${encodeURIComponent(String(tmdbId))}/seasons/${Number(season)}/episodes/${Number(episode)}`
          : `${CINEPRO_URL}/v1/movies/${encodeURIComponent(String(tmdbId))}`);
      res = await fetch(url, {
        headers: { Accept: "application/json" },
        // Sidecar scrape budget: successful OMSS scrapes complete well under
        // 40 s (live-probed); waits beyond this are hung upstream providers
        // (Videasy/VixSrc alone dragged resolves to 186–486 s) that produced
        // multi-minute loading spinners for a result that was not coming.
        // Env override keeps it testable. The engine's executeWithTimeout
        // race (timeoutMs) remains the outer bound.
        signal: AbortSignal.timeout(process.env.STREAMX_CINEPRO_TIMEOUT_MS ? Number(process.env.STREAMX_CINEPRO_TIMEOUT_MS) : 90000),
      });
    } catch (err) {
      // Sidecar down / unreachable → a soft, honest miss (embedding partners
      // remain available); never a hard 500.
      console.warn("[CineProEngine] sidecar unreachable:", err.message);
      if (attempt === 2) {
        resolveCache.set(cacheKey, { data: null, at: Date.now(), miss: true });
        return null;
      }
      await new Promise((r) => setTimeout(r, 1500));
      continue;
    }
    if (res.ok) break;
    if (attempt === 2) {
      resolveCache.set(cacheKey, { data: null, at: Date.now(), miss: true });
      return null;
    }
    await new Promise((r) => setTimeout(r, 1500));
  }

  const data = await res.json().catch(() => null);
  const sources = (data && Array.isArray(data.sources)) ? data.sources : [];
  const miss = sources.length === 0;
  resolveCache.set(cacheKey, { data, at: Date.now(), miss });
  return data;
}

// ── Normalisation ────────────────────────────────────────────────────────────
const DIRECT_TYPES = new Set(["hls", "mp4", "dash", "webm", "http"]);

// CinePro proxy URLs reference its own host. Normalise any host it reports
// (localhost, 127.0.0.1, its container hostname …) onto the configured public
// base so browser clients always face a reachable, allowlisted endpoint.
function normaliseProxyUrl(url) {
  if (!url) return url;
  try {
    const parsed = new URL(url);
    if (parsed.searchParams.has("data") && parsed.pathname === "/v1/proxy") {
      const base = CINEPRO_PUBLIC_URL || CINEPRO_URL;
      return `${base}/v1/proxy?data=${parsed.searchParams.get("data")}`;
    }
    return url;
  } catch {
    return url;
  }
}

function extractSources(sourceResponse) {
  const sources = [];
  const subtitles = [];
  const seenSubUrls = new Set();

  if (!sourceResponse || typeof sourceResponse !== "object") {
    throw new ExtensionError("ENGINE_MALFORMED_RESPONSE", "CinePro returned a non-object response");
  }

  const rawSources = Array.isArray(sourceResponse.sources) ? sourceResponse.sources : [];
  for (const s of rawSources) {
    if (!s || !s.url) continue;
    const type = String(s.type || "").toLowerCase();
    // Release-blocking rule: third-party iframe player pages must never feed
    // the native video/HLS pipeline. Only real media formats are relayed.
    if (!DIRECT_TYPES.has(type) || type === "embed" || /\/embed\//i.test(s.url)) continue;

    let normalisedType;
    if (type === "hls" || /\.m3u8(\?|$)/i.test(s.url)) normalisedType = StreamFormat.HLS;
    else if (type === "mp4" || /\.mp4(\?|$)/i.test(s.url)) normalisedType = StreamFormat.MP4;
    else if (type === "webm") normalisedType = StreamFormat.WEBM;
    else if (type === "dash") normalisedType = StreamFormat.DASH;
    else normalisedType = StreamFormat.MP4; // 'http' bare files; conservative default

    sources.push({
      url: normaliseProxyUrl(String(s.url)),
      type: normalisedType,
      quality: String(s.quality || "auto"),
      audioTracks: Array.isArray(s.audioTracks) ? s.audioTracks : [],
      providerTag: s.provider?.id || "cinepro",
    });
  }

  const rawSubs = Array.isArray(sourceResponse.subtitles) ? sourceResponse.subtitles : [];
  for (const sub of rawSubs) {
    if (!sub || !sub.url) continue;
    const url = normaliseProxyUrl(String(sub.url));
    if (seenSubUrls.has(url)) continue;
    seenSubUrls.add(url);
    subtitles.push({
      label: String(sub.label || "Subtitles"),
      srclang: "und", // OMSS labels are display names, not ISO codes
      src: url,
      kind: "subtitles",
      default: false,
    });
  }

  if (sources.length === 0) {
    throw new ExtensionError(
      "NO_DIRECT_SOURCE",
      "CinePro scraped its providers but none returned a usable direct media stream (embed-only results are not direct sources)"
    );
  }

  return { sources, subtitles };
}

// Honest failure shape — identical card contract to the movie-scraper engine.
function buildNoDirectFailure(mediaType, tmdbId, code, message) {
  return {
    success: false,
    media: { type: mediaType, tmdbId: String(tmdbId) },
    provider: "cinepro-direct",
    providerName: "CinePro Direct Fallback Engine",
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

export class CineProEngineResolver extends ExtensionProvider {
  constructor() {
    super({
      id: "cinepro-direct",
      name: "CinePro Direct Fallback Engine",
      version: "1.0.0",
      description:
        "CineJoy second-stage Direct Stream resolver backed by a self-hosted CinePro Core (OMSS) sidecar. Fans out across many third-party scrapers in parallel for titles the movie-scraper vault does not carry; normalises HLS/MP4 sources with quality levels, audio-track metadata and subtitles; enforces episode identity by endpoint construction.",
      supportedTypes: [ContentType.MOVIE, ContentType.TV],
      timeoutMs: 240000,
      enabled: true,
    });
  }

  async resolveSources(id, options = {}) {
    return this.executeWithTimeout(async () => {
      const tmdbId = String(id ?? "").trim();
      if (!tmdbId) {
        throw new ExtensionError("INVALID_PARAMETERS", "Missing TMDB id for CinePro engine resolution");
      }

      const mediaType = String(options.mediaType || "movie").toLowerCase();
      if (!["movie", "tv"].includes(mediaType)) {
        throw new ExtensionError(
          "UNSUPPORTED_MEDIA_TYPE",
          `CinePro engine does not support media type '${mediaType}' (only movie/tv). Use the Embedded Stream providers for this content.`
        );
      }

      const season = options.season !== undefined && options.season !== null ? Number(options.season) : null;
      const episode = options.episode !== undefined && options.episode !== null ? Number(options.episode) : null;
      const title = options.title || "";

      // Identity gate: TV requests must be fully qualified (season AND
      // episode, positive integers); the OMSS tv endpoint is keyed by
      // (id, season, episode), so returned sources can only belong to the
      // requested episode. Movies go through the movie endpoint which accepts
      // no season/episode at all.
      if (mediaType === "tv" && (!season || !episode || season < 1 || episode < 1)) {
        throw new ExtensionError(
          "INVALID_PARAMETERS",
          `CinePro engine TV request requires positive integers for season and episode ` +
            `(received season=${season}, episode=${episode})`
        );
      }

      const data = await resolveUpstream(tmdbId, mediaType, season, episode, Boolean(options.forceRefresh));
      const sources = (data && Array.isArray(data.sources)) ? data.sources : [];
      if (!data || sources.length === 0) {
        // Honest miss (no upstream source OR sidecar unreachable).
        return buildNoDirectFailure(
          mediaType,
          tmdbId,
          "NO_DIRECT_SOURCE",
          `CinePro Direct Fallback Engine has no direct source for ${mediaType}:${tmdbId}` +
            (mediaType === "tv" ? ` S${season}E${episode}` : "")
        );
      }

      let extracted;
      try {
        extracted = extractSources(data);
      } catch (err) {
        if (err.code === "NO_DIRECT_SOURCE" || err.code === "ENGINE_MALFORMED_RESPONSE") {
          return buildNoDirectFailure(mediaType, tmdbId, err.code, err.message);
        }
        throw err;
      }

      const seasonEcho = mediaType === "tv" ? season : null;
      const episodeEcho = mediaType === "tv" ? episode : null;

      // OMSS-sidecar providers report the stream's language through each source's
      // own audioTrack entry (VidApi labels audio "Original"; VidRock labels
      // by server name, e.g. "English"/"Hindi"). Surface the label as the
      // per-source `language` display field when it is trustworthy — noise
      // placeholders ("Unknown", empty) are dropped so unlabeled stays null.
      const trustLabel = (label) => {
        const t = String(label || "").trim();
        if (!t) return null;
        if (/^unknown$/i.test(t)) return null;
        return t.slice(0, 40);
      };

      const normalized = createNormalizedPlaybackResult({
        providerId: this.id,
        playbackType: PlaybackType.DIRECT,
        mediaId: tmdbId,
        title,
        season: seasonEcho,
        episode: episodeEcho,
        sources: extracted.sources.map((src) => {
          const track = Array.isArray(src.audioTracks) ? src.audioTracks.find((t) => trustLabel(t.label || t.language)) : null;
          return {
          url: src.url,
          type: src.type,
          quality: src.quality,
          renditions: extracted.sources.map((s) => s.quality),
          headers: {}, // per-source headers travel inside the OMSS proxy data blob
          expiresAt: new Date(Date.now() + SOURCE_CACHE_TTL_MS).toISOString(),
          language: track ? trustLabel(track.label || track.language) : null,
          // Relay through CineJoy's backend media proxy: upstream segment
          // responses lack Access-Control-Allow-Origin (verified), so
          // browser-side cross-origin HLS fetches fail even with a clean
          // source. Server-side relay avoids CORS entirely and (on a
          // non-blocked deployment IP) the upstream CDN's fingerprint
          // filtering as well.
          requiresProxy: true,
          };
        }),
        subtitles: extracted.subtitles,
        audioTracks: extracted.sources
          .flatMap((s) => s.audioTracks)
          .map((t, i) => ({ id: `at-${i}`, language: t.language || "und", label: t.label || t.language || "Audio Track", isDefault: i === 0 })),
        refererRequired: false,
        embedUrl: null,
        sandboxPolicy: null,
        capabilities: {
          supportsDirectPlayback: true,
          supportsEmbedPlayback: false,
          supportsQualitySelection: true, // HLS multilevel master playlists verified
          supportsSubtitles: extracted.subtitles.length > 0,
        },
      });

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
        fallbackFor: "movie-scraper", // telemetry: this engine served after a vault miss
        ...normalized,
        capabilities: {
          ...normalized.capabilities,
          supportsAudioSelection: normalized.audioTracks.length > 1,
        },
      };
    });
  }

  async checkHealth() {
    const started = Date.now();
    try {
      const res = await fetch(`${CINEPRO_URL}/v1/health`, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`health endpoint returned ${res.status}`);
      const body = await res.json();
      return {
        ok: body.status === "operational",
        latencyMs: Date.now() - started,
        message: `CinePro sidecar ${body.status} (${(body.endpoints && body.endpoints.movie) || "?"})`,
      };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - started, message: err.message };
    }
  }
}

export const cineProEngineResolver = new CineProEngineResolver();
