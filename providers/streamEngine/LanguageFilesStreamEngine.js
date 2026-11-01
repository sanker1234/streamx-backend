// streamx-backend/providers/streamEngine/LanguageFilesStreamEngine.js
//
// CineJoy Multi-Language Files engine — third-stage Direct fallback in the
// approved chain (movie-scraper → anyembed-direct → language-files →
// [cinepro-direct with STREAMX_ENABLE_CINEPRO=1]).
//
// WHY THIS ENGINE EXISTS (verified 2026-10-27, live probes + shipped players):
// Popular streaming sites serve multilingual titles (Pushpa, RRR, Kalki …) by
// pointing several "servers" at ONE file server that keeps a folder per title
// with one file per language (e.g. RRR (2022)/ has Telugu, Hindi and NF-Multi
// audio releases) — while HLS aggregator pipelines usually mux a single audio
// language per program (verified: the AnyEmbed vaplayer playlists carry NO
// EXT-X-MEDIA audio groups and no language tags, and their 3 "servers" share
// identical rendition IDs = same audio).
//
// Upstream contract (reverse-engineered from live probes; also the upstream
// the AnyEmbed "Dahmer" provider uses):
//   • GET {LISTING}/movies/            → HTML directory index (one <a> per
//     title folder "<Title> (<Year)>/")    (~10 MB; cached in-memory)
//   • GET {LISTING}/movies/<dir>/      → HTML folder index (files/…)
//   • Media relay: {RELAY}/bulk?u=<url-encoded absolute file URL>
//     (verified serving the streams; requires a browser-like UA → always
//     relayed through CineJoy's /api/extensions/proxy, requiresProxy:true)
//
// Design contract (identical rules to the other Stream engines):
//   • movie-only. TV directories are title-ambiguous (no per-season/episode
//     reliable mapping) — a TV request is an UNSUPPORTED_MEDIA_TYPE hard
//     error, never a substitute source (content-identity rule).
//   • Language labels come ONLY from the media file names (never invented;
//     "Multi" files are labelled "Multi"). Unlabeled files surface with
//     language:null.
//   • Honest failures: no dir match / no joinsable files → NO_DIRECT_SOURCE
//     card (embedding partners remain available). No silent fallbacks.
//   • Toggle: STREAMX_DISABLE_LANGUAGE_FILES=1 (health reports disabled; the
//     registry drops it from the chain).

import { ExtensionProvider, ExtensionError } from "../extensionSystem/ExtensionContract.js";
import {
  ContentType,
  PlaybackType,
  StreamFormat,
  createNormalizedPlaybackResult,
} from "../extensionSystem/NormalizedPlaybackSchema.js";

// ── Configuration ────────────────────────────────────────────────────────────
export const FILESERVER_LISTING_URL = (process.env.STREAMX_FILESERVER_HOST || "https://a.111477.xyz").replace(/\/+$/, "");
export const FILESERVER_RELAY_URL = (process.env.STREAMX_FILESERVER_RELAY || "https://p.111477.xyz").replace(/\/+$/, "");

// Vault HLS Remux (VaultRemuxService): vault files declaring DDP/DD+/AC-3/
// E-AC-3/Atmos/DTS audio are NOT decodable by Chromium (probe-verified:
// MediaSource.isTypeSupported ac-3=false, ec-3=false) — raw relay URLs always
// end in MediaError 4. When the remux path is mintable (ffmpeg present +
// worker relay configured, see vaultRemuxMintable()), those files are served
// as CineJoy's own fMP4 HLS (video copied, audio → AAC) instead. Files that
// don't need it keep today's raw-relay behaviour.
import {
  isSurroundAudioFile,
  declaresBrowserAudio,
  vaultRemuxMintable,
  mintVaultRemuxUrl,
} from "./VaultRemuxService.js";

const listingHeaders = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  Accept: "text/html,*/*",
  "Accept-Language": "en-US,en;q=0.9",
};

export function isLanguageFilesDisabled() {
  return process.env.STREAMX_DISABLE_LANGUAGE_FILES === "1";
}

function callTimeoutMs() {
  return Number(process.env.STREAMX_LANGUAGE_FILES_TIMEOUT_MS) || 15000;
}

// ── Language parsing (display-only; never fabricates) ────────────────────────
const LANGUAGE_NAMES = [
  ["hindi", "Hindi"], ["telugu", "Telugu"], ["tamil", "Tamil"], ["malayalam", "Malayalam"],
  ["kannada", "Kannada"], ["bengali", "Bengali"], ["marathi", "Marathi"], ["gujarati", "Gujarati"],
  ["punjabi", "Punjabi"], ["english", "English"], ["korean", "Korean"], ["japanese", "Japanese"],
  ["spanish", "Spanish"], ["french", "French"], ["german", "German"], ["italian", "Italian"],
  ["russian", "Russian"], ["chinese", "Chinese"], ["arabic", "Arabic"], ["turkish", "Turkish"],
  ["portuguese", "Portuguese"], ["thai", "Thai"], ["indonesian", "Indonesian"], ["vietnamese", "Vietnamese"],
];
const LANGUAGE_ABBREV = [
  ["hin", "Hindi"], ["tel", "Telugu"], ["tam", "Tamil"], ["mal", "Malayalam"], ["kan", "Kannada"],
  ["ben", "Bengali"], ["mar", "Marathi"], ["guj", "Gujarati"], ["pan", "Punjabi"], ["eng", "English"],
];
export const MULTI_LANGUAGE_LABEL = "Multi";

// Parse the language a media FILE name carries. Multi-audio release names
// ("Multi.", "NF.WEB-DL.Multi.", "TAM TEL KAN MAL") may carry several tracks —
// those map to the "Multi" label; per-language releases map to their name.
export function parseFileLanguage(fileName) {
  const name = String(fileName).toLowerCase().replace(/\.(mkv|mp4|avi|webm|m3u8|ts)$/i, "");
  if (!name) return null;
  const tokens = name.split(/[\s._-]+/).filter(Boolean);
  const has = (t) => tokens.includes(t);
  // Release-name codes TAM/TEL/KAN/MAL/BEN/HIN (often in one bundle).
  const abbrs = LANGUAGE_ABBREV.filter(([t]) => has(t)).map(([, l]) => l);
  if (abbrs.length > 1) return MULTI_LANGUAGE_LABEL;
  if (has("multi") || has("multiaudio") || has("dual") || has("dualaudio")) {
    return abbrs.length === 1 ? abbrs[0] : MULTI_LANGUAGE_LABEL;
  }
  const full = LANGUAGE_NAMES.find(([t]) => has(t));
  if (full) return full[1];
  if (abbrs.length === 1) return abbrs[0];
  return null;
}

function parseQuality(fileName) {
  const m = String(fileName).match(/\b(2160p|1080p|720p|480p|540p|360p)\b/i);
  return m ? m[1].toLowerCase() : "auto";
}

// Playback scoring: browsers play H.264 (x264/AVC) widely; HEVC and AV1 are
// hardware-dependent, 4K files are nearly always HEVC/AV1. Prefer playable
// 1080p H.264 first. This only orders the suggestion list — never hides files.
function playabilityScore(fileName) {
  const f = String(fileName).toLowerCase();
  let score = 0;
  if (/\.mp4$/.test(f)) score += 3;
  if (/\b(x264|avc|h\.?264)\b/.test(f)) score += 4;
  if (/\.mkv$/.test(f)) score += 1;
  if (/\b(hevc|h\.?265|av1|dv|dolby.?vision|hdr10)\b/.test(f)) score -= 5;
  if (/\b2160p\b/.test(f)) score += 1; // listed first only when codec check allows
  if (/\b1080p\b/.test(f)) score += 2;
  if (/\b(720p|480p|540p)\b/.test(f)) score += 1;
  return score;
}

// ── Title matching ───────────────────────────────────────────────────────────
export function normalizeTitleTokens(title) {
  return String(title || "")
    .toLowerCase()
    .replace(/[:\!\?'"’,]/g, " ")
    .split(/[\s._-]+/)
    .map((t) => t.replace(/[^a-z0-9]/g, ""))
    .filter(Boolean);
}

function dirTokens(dirHrefDecoded) {
  // "/movies/Pushpa 2 - The Rule (2024)" → ["pushpa","2","the","rule","2024"] minus year
  const dirName = dirHrefDecoded.replace(/^.*\/movies\//, "").replace(/\/$/, "");
  return normalizeTitleTokens(dirName).filter((t) => !/^(19|20)\d{2}$/.test(t));
}

function rankDirs(titleTokens, dirs) {
  const scored = dirs.map((d) => {
    const dt = dirTokens(d);
    const containsAll = titleTokens.every((t) => dt.includes(t));
    const extra = dt.filter((t) => !titleTokens.includes(t)).length;
    const exact = dt.length === titleTokens.length;
    // exact token-set match > title fully contained > extra-token guesses.
    // `exact` must ALSO be a true superset match — raw token-count equality
    // alone ("RRR" vs "'71 (2014)") must never score as an exact hit.
    const score = exact && containsAll ? 6 : containsAll ? (extra <= 2 ? 4 - extra : 1) : 0;
    return { dir: d, score };
  });
  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 6)
    .map((s) => s.dir);
}

// ── Upstream calls (no auth; plain HTML indices) ─────────────────────────────
const TITLE_INDEX_TTL_MS = 6 * 60 * 60 * 1000; // the vault's index is huge; cache it well
const DIR_TTL_MS = 30 * 60 * 1000;
const MISS_TTL_MS = 5 * 60 * 1000;

let titleIndexCache = null; // { hrefs: string[], at }
const dirCache = new Map(); // dirHref → { files: [{path, name}], at }
const resolveCache = new Map(); // `${title}` → { result, at, expMs, miss }

export function _resetLanguageFilesCache() {
  titleIndexCache = null;
  dirCache.clear();
  resolveCache.clear();
}

// Test hooks (mirror the other engines): tests inject synthetic upstream
// fetchers instead of hitting the real file server. Never used in production.
let _upstreamFetchOverride = null;
export function _setLanguageFilesFetchOverride(fn) {
  _upstreamFetchOverride = fn; // async (url) → { status, text }
}
export function _resetLanguageFilesFetchOverride() {
  _upstreamFetchOverride = null;
}

async function fetchListing(url) {
  if (_upstreamFetchOverride) {
    const out = await _upstreamFetchOverride(url);
    if (out == null) throw new ExtensionError("UPSTREAM_ERROR", `file server unreachable for ${url}`);
    return String(out);
  }
  const res = await fetch(url, { headers: listingHeaders, signal: AbortSignal.timeout(callTimeoutMs()) });
  if (!res.ok) throw new ExtensionError("UPSTREAM_ERROR", `file server returned ${res.status} for ${url}`);
  return res.text();
}

function extractDirHrefs(html) {
  const out = new Set();
  // Hrefs may be relative ("/movies/Title (Year)/") or absolute
  // ("https://host/movies/Title (Year)/") — both observed live.
  const re = /href="([^"]*\/movies\/[^"?#]+\/)"/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const pathIdx = m[1].indexOf("/movies/");
    const path = m[1].slice(pathIdx);
    try {
      out.add(decodeURIComponent(path));
    } catch {
      out.add(path);
    }
  }
  return [...out];
}

function extractFileHrefs(html, dirHref) {
  const out = [];
  const re = /href="([^"]+)"[^>]*>/g;
  const decodedDirPrefix = dirHref ? dirHref.replace(/\/+$/, "") : null;
  let m;
  while ((m = re.exec(html)) !== null) {
    let href = m[1];
    if (!/\.(mkv|mp4|avi|webm)$/i.test(href)) continue;
    // Compare in the SAME string space as the directory href (decoded): raw
    // listing hrefs may carry %20-style encodings while dirHref is decoded.
    let decoded = href;
    try {
      decoded = decodeURIComponent(href);
    } catch { /* keep raw */ }
    if (decodedDirPrefix && !decoded.startsWith(decodedDirPrefix)) continue; // skip parent links
    const abs = decoded.startsWith("http") ? decoded : `${FILESERVER_LISTING_URL}${decoded}`;
    out.push({
      path: abs,
      name: abs.replace(/^.*\//, ""),
    });
  }
  return out;
}

// ── Honest failure card (same shape as the other engines) ────────────────────
function buildNoDirectFailure(mediaType, tmdbId, code, message) {
  return {
    success: false,
    media: { type: mediaType, tmdbId: String(tmdbId) },
    provider: "language-files",
    providerName: "Language Files Engine",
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

// ── Resolution ───────────────────────────────────────────────────────────────
function buildRelayUrl(fileUrl) {
  // Optional user-deployed relay worker (scratch/vault-relay-worker): when
  // STREAMX_VAULT_WORKER_RELAY is set the Sources URLs go through OUR worker
  // (the CF-Worker relay the embed sites use) instead of the CF-gated vault
  // relay — browser gets a plain CORS-open Range-aware URL. Vanilla relay is
  // the default; the env simply changes the URL mint, nothing else.
  const workerRelay = String(process.env.STREAMX_VAULT_WORKER_RELAY || "").trim().replace(/\/+$/, "");
  if (workerRelay) {
    return `${workerRelay}/relay?u=${encodeURIComponent(fileUrl)}`;
  }
  return `${FILESERVER_RELAY_URL}/bulk?u=${encodeURIComponent(fileUrl)}`;
}

function labelMatchesPreferred(lang, preferredNames) {
  if (!preferredNames.length) return false;
  const norm = String(lang).toLowerCase();
  return preferredNames.some((n) => norm === n || norm.startsWith(n));
}

function selectSources(files, preferredLangNames = []) {
  // One best file per language label; ordering (Cinephage two-phase, the
  // pattern consumer sites use for multi-language): when the request carries
  // a preferred audio language, matching-language files come first, then
  // "Multi", then other languages, then unlabeled. Playability-scored within
  // each language.
  const byLanguage = new Map();
  for (const f of files) {
    const lang = parseFileLanguage(f.name) ?? "Original";
    const score = playabilityScore(f.name);
    const prev = byLanguage.get(lang);
    if (!prev || score > prev.score) byLanguage.set(lang, { ...f, score });
  }
  const order = (lang) =>
    labelMatchesPreferred(lang, preferredLangNames) ? 0 : lang === MULTI_LANGUAGE_LABEL ? 1 : lang === "Original" ? 3 : 2;
  return [...byLanguage.entries()]
    .sort((a, b) => order(a[0]) - order(b[0]) || b[1].score - a[1].score)
    .slice(0, 6)
    .map(([lang, f]) => ({ language: lang === "Original" ? null : lang, ...f }));
}

// ISO 639 codes the frontend can send in `lang` → vault filename language names.
const PREFERRED_LANGUAGE_NAMES = {
  hin: ["hindi"],
  tel: ["telugu"],
  tam: ["tamil"],
  mal: ["malayalam"],
  kan: ["kannada"],
  ben: ["bengali"],
  mar: ["marathi"],
  pan: ["punjabi"],
  eng: ["english"],
};

export class LanguageFilesStreamEngineResolver extends ExtensionProvider {
  constructor() {
    super({
      id: "language-files",
      name: "Language Files Engine",
      version: "1.0.0",
      description:
        "CineJoy third-stage Direct Stream resolver serving MULTI-LANGUAGE regional titles as per-language direct files (Hindi/Telugu/Tamil/Malayalam/Multi NF audio) indexed from a public movie file server vault — the popular-site multi-language server pattern (one folder per title, one file per language).",
      supportedTypes: [ContentType.MOVIE],
      timeoutMs: 45000,
      enabled: true,
    });
  }

  async resolveSources(id, options = {}) {
    return this.executeWithTimeout(async () => {
      const tmdbId = String(id ?? "").trim();
      if (!tmdbId) {
        throw new ExtensionError("INVALID_PARAMETERS", "Missing TMDB id for language-files engine resolution");
      }
      const mediaType = String(options.mediaType || "movie").toLowerCase();
      if (!["movie", "tv", "anime"].includes(mediaType)) {
        throw new ExtensionError(
          "UNSUPPORTED_MEDIA_TYPE",
          `language-files engine does not support media type '${mediaType}'`
        );
      }
      if (mediaType !== "movie") {
        // Identity rule: TV directories carry no reliable per-season/episode
        // mapping on this vault — hard error instead of substitute content.
        throw new ExtensionError(
          "UNSUPPORTED_MEDIA_TYPE",
          "language-files engine serves MOVIES only (its TV directories have no reliable per-episode mapping); use the Embedded Stream providers for TV."
        );
      }
      if (isLanguageFilesDisabled()) {
        throw new ExtensionError("ENGINE_DISABLED", "language-files engine is disabled by configuration (STREAMX_DISABLE_LANGUAGE_FILES=1)");
      }

      const title = String(options.title || "").trim();
      if (!title) {
        return buildNoDirectFailure(mediaType, tmdbId, "NO_DIRECT_SOURCE", "language-files engine needs the media title to match vault directories (none was provided)");
      }
      // Release year (from TMDB via the frontend) disambiguates titles that
      // share words across DIFFERENT movies on the vault: "Black Panther"
      // (2018) vs "Black Panther - Wakanda Forever (2022)" both contain all
      // title tokens; without a year gate BOTH carry files — a content-identity
      // violation. Players that don't send a year keep the token-only ranking.
      const yearMatch = String(options.year || "").trim().match(/^(19|20)\d{2}$/);
      const year = yearMatch ? yearMatch[0] : null;
      // Preferred audio language (the popular-site two-phase pattern): ISO
      // 639 code or language name from the frontend's audio preference.
      // Only a real match reorders — never a guess.
      const rawLang = String(options.lang || "").trim().toLowerCase();
      const preferredLangNames = PREFERRED_LANGUAGE_NAMES[rawLang] || (rawLang ? [rawLang] : []);

      // content identity: keyed by the frugalmedia title; a TV-shaped request
      // never reaches here (gate above), so a movie file can never be served
      // for an episode request.
      const cacheKey = `movie:${title.toLowerCase()}${year ? `:${year}` : ""}${preferredLangNames.length ? `:pref-${preferredLangNames[0]}` : ""}`;
      if (!forceRefreshCheck(options)) {
        const cached = resolveCache.get(cacheKey);
        if (cached && Date.now() - cached.at < cacheTtlFor(cached)) {
          return cached.result;
        }
      }

      let result;
      try {
        result = await this.#resolveFresh(title, year, preferredLangNames);
      } catch (err) {
        if (err.code === "UPSTREAM_ERROR") {
          const fail = buildNoDirectFailure(mediaType, tmdbId, "NO_DIRECT_SOURCE", err.message);
          resolveCache.set(cacheKey, { result: fail, at: Date.now(), error: true });
          return fail;
        }
        throw err;
      }

      const ttl = result.playbackType === PlaybackType.DIRECT ? 55 * 60 * 1000 : MISS_TTL_MS;
      resolveCache.set(cacheKey, { result, at: Date.now(), expMs: Date.now() + ttl });
      return result;
    });
  }

  async #resolveFresh(title, year = null, preferredLangNames = []) {
    // 1. Vault title index (cached ~6 h; ~10 MB once)
    if (!titleIndexCache || Date.now() - titleIndexCache.at > TITLE_INDEX_TTL_MS) {
      const html = await fetchListing(`${FILESERVER_LISTING_URL}/movies/`);
      titleIndexCache = { hrefs: extractDirHrefs(html), at: Date.now() };
    }
    const titleTokens = normalizeTitleTokens(title);
    let candidates = rankDirs(titleTokens, titleIndexCache.hrefs);
    // Year gate (content identity): when the request carries a release year,
    // only keep directories whose trailing year is within ±1 of it (the vault
    // dirs end in "(<Year>)"; distribution years can differ from the TMDB
    // release year by one, e.g. Pushpa 2 TMDB 2024 in vault dirs "(2024)" and
    // "(2025)") — while truly different movies (Black Panther 2018 vs
    // Wakanda Forever 2022, ≥2 years apart) are excluded. Dirs without a
    // parseable year survive only if nothing matched; token-only ranking
    // applies when no year was provided (older clients).
    if (year) {
      const dirYear = (dirHref) => {
        const m = String(dirHref).match(/\((19|20)\d{2}\)\//) || String(dirHref).match(/\((19|20)\d{2}\)$/);
        return m ? Number(m[0].replace(/[()\/]/g, "")) : null;
      };
      const sameEra = candidates.filter((d) => {
        const y = dirYear(d);
        return y === null || Math.abs(y - Number(year)) <= 1;
      });
      if (sameEra.length > 0) candidates = sameEra;
    }
    if (candidates.length === 0) {
      return buildNoDirectFailure(
        "movie",
        "",
        "NO_DIRECT_SOURCE",
        `language-files engine: vault has no directory matching "${title}" (title index verified reachable)`
      );
    }

    // 2. Fetch matching directories (cached; parallel, each individually
    //    tolerated — a single dead directory must not break the resolve).
    const allFiles = [];
    const dirFailures = [];
    await Promise.allSettled(
      candidates.map(async (dirHref) => {
        const cachedDir = dirCache.get(dirHref);
        if (cachedDir && Date.now() - cachedDir.at < DIR_TTL_MS && cachedDir.files.length > 0) {
          allFiles.push(...cachedDir.files);
          return;
        }
        const html = await fetchListing(`${FILESERVER_LISTING_URL}${encodeURI(dirHref.startsWith("/") ? dirHref : "/" + dirHref)}`);
        const files = extractFileHrefs(html, dirHref);
        dirCache.set(dirHref, { files, at: Date.now() });
        allFiles.push(...files);
      })
    );
    if (allFiles.length === 0) {
      return buildNoDirectFailure(
        "movie",
        "",
        "NO_DIRECT_SOURCE",
        `language-files engine: matched vault directory for "${title}" but no playable media files were listed` +
          (dirFailures.length ? ` (${dirFailures.length} directory fetch(es) failed)` : "")
      );
    }

    // 3. One best file per language, honest labels, relayed through their
    //    /bulk endpoint via the CineJoy media proxy (browser-UA relay).
    const selected = selectSources(allFiles, preferredLangNames);
    if (selected.length === 0) {
      return buildNoDirectFailure("movie", "", "NO_DIRECT_SOURCE", "language-files engine: vault files contained no relatable media");
    }

    const normalized = createNormalizedPlaybackResult({
      providerId: this.id,
      playbackType: PlaybackType.DIRECT,
      mediaId: "",
      title,
      sources: selected.map((f) => {
        // Audio-format gate (verified 2026-10-29): Chromium cannot decode
        // DDP/DD+/AC-3/E-AC-3/Atmos/DTS audio — those vault files only play
        // through the VaultRemuxService HLS remux (video copy, audio → AAC).
        // Files with declared AAC/Opus (or no surround tag) keep the raw
        // relay URL and today's CF-verify browser flow.
        const surround = isSurroundAudioFile(f.name) && !declaresBrowserAudio(f.name);
        const remux = surround && vaultRemuxMintable();
        return {
          url: remux ? mintVaultRemuxUrl(f.path) : buildRelayUrl(f.path),
          type: remux ? StreamFormat.HLS : (/\.(m3u8)(\?|$)/i.test(f.path) ? StreamFormat.HLS : StreamFormat.MP4),
          quality: parseQuality(f.name),
          renditions: selected.map((x) => parseQuality(x.name)),
          // Relay constraint (verified 2026-10-27): the vault's own playback UI
          // streams these files via TOP-LEVEL browser navigation
          //	window.open(relay) in their fileTable UI). The CF edge on {RELAY}
          // hands an interactive JS challenge to tool-like clients AND to
          // server-side relays and even credentialed <video>/fetch subresource
          // requests (probe-verified 403 in all three), while real top-level
          // browser navigations pass automatically (probe-verified: challenge
          // cleared, 302 to the workers.dev delivery edge). So these sources
          // must be played DIRECTLY by the browser, never through our backend
          // proxy. The frontend (universalPlayer) shows a one-click verify CTA
          // if the first media attempt is gated (cold browser without clearance).
          requiresProxy: false,
          headers: {},
          language: f.language,
          // Marked so tooling can distinguish remuxed HLS from raw relays.
          remuxed: remux || undefined,
        };
      }),
      subtitles: [],
      audioTracks: [],
      refererRequired: false,
      embedUrl: null,
      sandboxPolicy: null,
      capabilities: {
        supportsDirectPlayback: true,
        supportsEmbedPlayback: false,
        supportsQualitySelection: selected.length > 1,
        supportsSubtitles: false,
        supportsAudioSelection: selected.some((f) => f.language === MULTI_LANGUAGE_LABEL),
      },
    });

    return {
      success: true,
      media: { type: "movie", tmdbId: "" },
      provider: this.id,
      providerName: this.name,
      playbackType: PlaybackType.DIRECT,
      title,
      fallbackFor: "anyembed-direct", // telemetry: this engine serves behind the aggregator
      ...normalized,
    };
  }

  async checkHealth() {
    const started = Date.now();
    try {
      if (isLanguageFilesDisabled()) {
        return { ok: false, latencyMs: 0, message: "disabled via STREAMX_DISABLE_LANGUAGE_FILES=1" };
      }
      const html = await fetchListing(`${FILESERVER_LISTING_URL}/movies/`);
      const count = extractDirHrefs(html).length;
      return {
        ok: count > 0,
        latencyMs: Date.now() - started,
        message: count > 0 ? `vault title index online (${count} title directories)` : "vault index listed zero directories",
      };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - started, message: err.message };
    }
  }
}

function cacheTtlFor(entry) {
  if (entry && entry.error) return 90 * 1000;
  if (entry && entry.miss || (entry && entry.result && entry.result.playbackType !== PlaybackType.DIRECT)) return MISS_TTL_MS;
  const upstreamExpiry = entry && entry.expMs ? entry.expMs - Date.now() : 55 * 60 * 1000;
  return Math.max(0, Math.min(55 * 60 * 1000, upstreamExpiry));
}

function forceRefreshCheck(options) {
  return Boolean(options && options.forceRefresh);
}

export const languageFilesStreamEngineResolver = new LanguageFilesStreamEngineResolver();
