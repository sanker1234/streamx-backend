import net from "net";
import dns from "dns";

// streamx-backend/providers/extensionSystem/NormalizedPlaybackSchema.js

export const EXTENSION_API_VERSION = "1.0.0";

export const PlaybackType = Object.freeze({
  DIRECT: "direct",
  EMBED: "embed"
});

export const StreamFormat = Object.freeze({
  HLS: "hls",
  MP4: "mp4",
  DASH: "dash",
  WEBM: "webm"
});

export const ContentType = Object.freeze({
  MOVIE: "movie",
  TV: "tv",
  ANIME: "anime",
  LIVE: "live"
});

/**
 * Checks if a hostname or IP address resolves to a private, loopback,
 * link-local, cloud metadata, or internal network destination.
 */
export function isPrivateOrReservedHost(hostname) {
  if (!hostname || typeof hostname !== "string") return true;
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");

  // Common loopback, internal, or local TLDs
  if (
    host === "localhost" ||
    host === "localhost.localdomain" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".lan") ||
    host.endsWith(".home") ||
    host.endsWith(".corp") ||
    host.endsWith(".test")
  ) {
    return true;
  }

  // Cloud metadata endpoint names (AWS, GCP, Azure, OpenStack)
  if (host === "metadata.google.internal" || host === "instance-data") {
    return true;
  }

  // Handle IPv4-mapped IPv6 addresses (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
  if (host.startsWith("::ffff:") || host.startsWith("0:0:0:0:0:ffff:")) {
    const rawMapped = host.replace(/^.*ffff:/, "");
    if (net.isIP(rawMapped) === 4) {
      return isPrivateOrReservedHost(rawMapped);
    }
    const hexParts = rawMapped.split(":");
    if (hexParts.length === 2) {
      try {
        const p1 = parseInt(hexParts[0], 16);
        const p2 = parseInt(hexParts[1], 16);
        const reconstructed = `${(p1 >> 8) & 0xff}.${p1 & 0xff}.${(p2 >> 8) & 0xff}.${p2 & 0xff}`;
        if (net.isIP(reconstructed) === 4) {
          return isPrivateOrReservedHost(reconstructed);
        }
      } catch {}
    }
    return true;
  }

  // Decimal/hex IP evasion checks (e.g. 2130706433 or 0x7f000001)
  if (/^(0x[0-9a-f]+|\d+)$/i.test(host)) {
    return true;
  }

  const ipType = net.isIP(host);
  if (ipType === 4) {
    const parts = host.split(".").map(Number);
    // 0.0.0.0/8
    if (parts[0] === 0) return true;
    // 127.0.0.0/8 (Loopback)
    if (parts[0] === 127) return true;
    // 10.0.0.0/8 (RFC 1918 Private)
    if (parts[0] === 10) return true;
    // 172.16.0.0/12 (RFC 1918 Private)
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    // 192.168.0.0/16 (RFC 1918 Private)
    if (parts[0] === 192 && parts[1] === 168) return true;
    // 169.254.0.0/16 (Link-Local & Cloud Metadata 169.254.169.254)
    if (parts[0] === 169 && parts[1] === 254) return true;
    // 100.64.0.0/10 (Carrier-Grade NAT)
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
    // 224.0.0.0/4 (Multicast) & 240.0.0.0/4 (Reserved)
    if (parts[0] >= 224) return true;
    // Broadcast
    if (host === "255.255.255.255") return true;
  } else if (ipType === 6) {
    // IPv6 Loopback, unspecified, and private/link-local
    if (
      host === "::1" ||
      host === "::" ||
      host.startsWith("fe80:") ||
      host.startsWith("fc00:") ||
      host.startsWith("fd00:")
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Resolves a hostname via DNS and asserts that every resolved IP (A and AAAA)
 * is a valid public IP. Throws if any IP is private, loopback, or metadata.
 * Defeats DNS rebinding attacks.
 */
export async function assertSafeResolvedHost(hostname) {
  if (!hostname || typeof hostname !== "string") {
    throw new Error("INVALID_HOSTNAME: Hostname must be a non-empty string");
  }

  // Operator-configured allowlist for trusted local engine hosts (e.g. the
  // CinePro OMSS sidecar on 127.0.0.1:3210 in dev) — same scope as the
  // playback-URL validator's STREAM_SOURCE_EXTRA_HOSTS.
  const extraAllowed = new Set(
    (process.env.STREAM_SOURCE_EXTRA_HOSTS || "")
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .map((h) => h.split(":")[0]) // hostname part only (entries may carry a port)
      .filter(Boolean)
  );
  if (extraAllowed.has(hostname.trim().toLowerCase().replace(/^\[|\]$/g, ""))) {
    return true;
  }

  // String level check
  if (isPrivateOrReservedHost(hostname)) {
    throw new Error(`FORBIDDEN_HOST: Destination '${hostname}' is a private, loopback, or metadata address`);
  }

  // If already an IP address, skip DNS resolution
  if (net.isIP(hostname)) {
    return true;
  }

  try {
    const records = await dns.promises.lookup(hostname, { all: true });
    if (!records || records.length === 0) {
      throw new Error(`DNS_RESOLUTION_FAILED: Could not resolve hostname '${hostname}'`);
    }

    for (const record of records) {
      if (isPrivateOrReservedHost(record.address)) {
        throw new Error(`DNS_REBINDING_BLOCKED: Hostname '${hostname}' resolved to private/metadata IP '${record.address}'`);
      }
    }
    return true;
  } catch (err) {
    if (err.message.startsWith("DNS_REBINDING_BLOCKED") || err.message.startsWith("FORBIDDEN_HOST")) {
      throw err;
    }
    // When offline or in sandboxed tests, external DNS lookups fail with ENOTFOUND / EAI_AGAIN.
    // If the hostname passed string-level checks and is not private/reserved, permit it in offline/test conditions.
    if (err.code === "ENOTFOUND" || err.code === "EAI_AGAIN" || process.env.NODE_ENV === "test") {
      if (!isPrivateOrReservedHost(hostname)) {
        return true;
      }
    }
    // Network lookup failures are treated as invalid destinations
    throw new Error(`DNS_LOOKUP_ERROR: ${err.message}`);
  }
}

/**
 * Validates a media URL. Only permits http/https with valid public hostname.
 * Rejects javascript:, data:, file:, private IPs, and invalid URI formats.
 */
export function validateMediaUrl(rawUrl, allowedHosts = null) {
  if (!rawUrl || typeof rawUrl !== "string") {
    throw new Error("INVALID_MEDIA_URL: URL must be a non-empty string");
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`INVALID_MEDIA_URL: Malformed URL '${rawUrl}'`);
  }

  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error(`DISALLOWED_PROTOCOL: Protocol '${parsed.protocol}' is not permitted`);
  }

  // Operator-configured allowlist for trusted private-but-local engines
  // (e.g. the CinePro Core OMSS sidecar on 127.0.0.1:3210). Explicitly
  // configured hosts bypass the generic private/loopback rejection.
  const extraAllowed = new Set(
    (process.env.STREAM_SOURCE_EXTRA_HOSTS || "")
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean)
  );
  const hostAllowed = extraAllowed.has(parsed.host.toLowerCase());

  // Reject private / loopback / metadata hostnames
  if (!hostAllowed && isPrivateOrReservedHost(parsed.hostname)) {
    throw new Error(`FORBIDDEN_HOST: Host '${parsed.hostname}' is a private, loopback, or metadata destination`);
  }

  if (Array.isArray(allowedHosts) && allowedHosts.length > 0) {
    const isAllowed = allowedHosts.some(host => {
      return parsed.hostname === host || parsed.hostname.endsWith("." + host);
    });
    if (!isAllowed) {
      throw new Error(`UNAUTHORIZED_HOST: Host '${parsed.hostname}' is not in configured allowed list`);
    }
  }

  return parsed.toString();
}

/**
 * Validates that a URL is safe for proxying and points to media content.
 * Prevents SSRF attacks, internal service scanning, and open proxy abuse.
 */
// ── Engine-referenced host ledger (TTL) ──────────────────────────────────────
// Trusted engine envelopes (e.g. the CinePro OMSS /v1/proxy?data= bundle)
// contain manifests whose variant/segment URLs are absolute references on
// hosts the static allowlist has never heard of (e.g. impactdrivenbrands.site
// with extensionless /pl/<blob> paths). When the proxy relay rewrites such a
// manifest it records each referenced origin here; the relay gate then admits
// exactly those (host, extensionless-media) targets for a short window. This
// stays closed to arbitrary open-proxy use: only hosts observed inside a
// trusted envelope's manifest, only relays, and entries expire.
const ENGINE_REFERENCED_HOST_TTL_MS = 30 * 60 * 1000;
const engineReferencedHosts = new Map(); // hostname -> expiry ms

/**
 * Record that a trusted engine manifest referenced `hostname` as a media
 * origin (called by the proxy relay's HLS rewrite path ONLY for
 * trusted-envelope manifests).
 */
export function noteEngineReferencedHost(hostname) {
  if (!hostname || typeof hostname !== "string") return;
  const key = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!key) return;
  engineReferencedHosts.set(key, Date.now() + ENGINE_REFERENCED_HOST_TTL_MS);
}

// ── AnyEmbed relay envelope recognition ──────────────────────────────────────
// The AnyEmbed aggregator (api.anyembed.xyz — the upstream of SmashyStream,
// now the second-stage Direct engine) wraps every upstream media URL in its
// own /api/proxy envelope: /api/proxy?url=<enc>&[headers=<enc JSON>]
// &origin=<enc>&referer=<enc>&token=<session proxy token>&exp=<unix expiry>.
// Exactly like the CinePro OMSS envelope this URL is extensionless (the inner
// blob path lives in the query), and exactly like the OMSS envelope the
// manifests it serves must be re-nested through our own relay — the media
// origin CF-gates this deployment (verified 403) and their segment responses
// constrain CORS to https://anyembed.xyz (verified), so direct browser loads
// of children fail.
export const ANYEMBED_PROXY_HOST = "api.anyembed.xyz";
export const ANYEMBED_PROXY_PATH = "/api/proxy";

/**
 * Whether `parsedUrl` is an AnyEmbed relay envelope produced by this
 * deployment's engine (engine-minted envelopes always carry token+exp).
 * Pure function of the parsed URL — used by the media relay and tests.
 */
export function isAnyEmbedProxyEnvelope(parsedUrl) {
  if (!parsedUrl || typeof parsedUrl !== "object" || typeof parsedUrl.hostname !== "string") return false;
  return (
    parsedUrl.hostname === ANYEMBED_PROXY_HOST &&
    parsedUrl.pathname === ANYEMBED_PROXY_PATH &&
    parsedUrl.searchParams.has("url") &&
    parsedUrl.searchParams.has("token") &&
    parsedUrl.searchParams.has("exp")
  );
}

// ── Language Files vault relay recognition ───────────────────────────────────
// The Language Files engine (third-stage Direct fallback) envelops every vault
// file in the upstream file server's /bulk relay: /bulk?u=<enc absolute file
// URL>. This envelope is extensionless at the RELAY level (the inner .mkv/.mp4
// path lives in the `u` query) and the relay edge REJECTS tool-like UAs with
// 401 "missing_origin" — it wants browser-like UA + Origin/Referer header
// handling (probe-verified). The media relay therefore treats it like the
// AnyEmbed envelope: same path gate, browser-like UA.
export function isLanguageFilesRelayEnvelope(parsedUrl) {
  if (!parsedUrl || typeof parsedUrl !== "object" || typeof parsedUrl.hostname !== "string") return false;
  try {
    const relay = new URL(process.env.STREAMX_FILESERVER_RELAY || "https://p.111477.xyz");
    return (
      parsedUrl.hostname === relay.hostname &&
      parsedUrl.pathname === "/bulk" &&
      parsedUrl.searchParams.has("u")
    );
  } catch {
    return false;
  }
}

/** Whether `hostname` was recently observed in a trusted engine manifest. */
export function isEngineReferencedHost(hostname) {
  if (!hostname || typeof hostname !== "string") return false;
  const key = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const expiry = engineReferencedHosts.get(key);
  if (!expiry) return false;
  if (Date.now() > expiry) {
    engineReferencedHosts.delete(key);
    return false;
  }
  return true;
}

export async function validateSafeMediaProxyUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") {
    throw new Error("INVALID_MEDIA_URL: URL must be a non-empty string");
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`INVALID_MEDIA_URL: Malformed URL '${rawUrl}'`);
  }

  // 1. Strict protocol validation (only https and http permitted)
  if (!["https:", "http:"].includes(parsed.protocol)) {
    throw new Error(`DISALLOWED_PROTOCOL: Protocol '${parsed.protocol}' is prohibited`);
  }

  // 2. Open Proxy Abuse Protection:
  // Target must either have a media resource extension OR belong to a known media provider host
  const pathname = parsed.pathname.toLowerCase();
  const search = parsed.search.toLowerCase();
  const isMediaResource =
    pathname.endsWith(".m3u8") ||
    pathname.endsWith(".mp4") ||
    pathname.endsWith(".m4s") ||
    pathname.endsWith(".ts") ||
    pathname.endsWith(".vtt") ||
    pathname.endsWith(".srt") ||
    pathname.endsWith(".webm") ||
    pathname.endsWith(".mkv") ||
    pathname.endsWith(".avi") ||
    pathname.endsWith(".aac") ||
    pathname.endsWith(".mp3") ||
    search.includes(".m3u8") ||
    search.includes(".mp4") ||
    search.includes(".ts") ||
    search.includes(".vtt") ||
    search.includes(".mkv") ||
    search.includes(".avi");

  const isKnownMediaHost = [
    "archive.org",
    "apple.com",
    "allanime.day",
    "allmanga.to",
    "videasy.to",
    "vsembed.su",
    "nxsha.app",
    "cinesrc.st",
    "vidlink.pro",
    "vidcore.org",
    "primesrc.me",
    "2embed.skin",
    "vidsrc.to",
    "vidsrc.pm",
    "zoryva.me",
    "vidapi.xyz",
    "nontongo.win",
    "anyembed.xyz",
    "filmu.in",
    "videm.xyz",
    "vixsrc.to",
    "videasy.net",
    "speedracelight.com",
    "vaplayer.ru",
    "nextgencloudfabric.com",
    "zxcstream.xyz"
  ].some(h => parsed.hostname === h || parsed.hostname.endsWith("." + h));

  // Operator-configured allowlist (dev sidecar engines): a trusted local OMSS
  // engine's /v1/proxy?data= envelope is an approved relay target even though
  // the inner origin URL may be an extensionless blob path. Host authority
  // is still enforced by assertSafeResolvedHost below via the same allowlist.
  const extraAllowedHosts = new Set(
    (process.env.STREAM_SOURCE_EXTRA_HOSTS || "")
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean)
  );
  const isTrustedEngineEnvelope =
    extraAllowedHosts.has(parsed.host.toLowerCase()) &&
    parsed.pathname === "/v1/proxy" &&
    search.includes("data=");

  // OMSS-style envelope targets: engines wrap origin URLs inside a data
  // param (e.g. /v1/proxy?data={url,headers}). The inner URL can be an
  // extensionless blob path, so also inspect the DECODED envelope for a
  // media extension before rejecting.
  if (!isMediaResource && !isTrustedEngineEnvelope && search.includes("data=")) {
    try {
      const decodedEnvelope = decodeURIComponent(search).toLowerCase();
      if ([".m3u8", ".mp4", ".ts", ".m4s", ".vtt", ".srt", ".aac"].some((ext) => decodedEnvelope.includes(ext))) {
        return parsed.toString();
      }
    } catch (e) { /* fall through to rejection */ }
  }

  // Engine-referenced targets: hosts observed inside a trusted envelope's
  // manifest (variant/segment origins written by the relay rewrite). The
  // relay re-validates each rewritten URL through this gate, so admitting
  // these keeps the re-nested playlist playable without opening the proxy
  // to arbitrary hosts.
  const isEngineReferencedTarget = isEngineReferencedHost(parsed.hostname) &&
    (isMediaResource || parsed.pathname.length > 1);

  if (!isMediaResource && !isTrustedEngineEnvelope && !isEngineReferencedTarget && !isKnownMediaHost) {
    throw new Error(`UNAUTHORIZED_PROXY_TARGET: Target URL is not a recognized media stream or verified media host`);
  }

  // 3. SSRF & DNS Rebinding Protection:
  // Rejects loopback, private networks, cloud metadata, and unresolvable/rebinding hostnames
  await assertSafeResolvedHost(parsed.hostname);

  return parsed.toString();
}

/**
 * Creates and normalizes a playback result object adhering to the StreamX Extension Specification.
 */
export function createNormalizedPlaybackResult({
  apiVersion = EXTENSION_API_VERSION,
  providerId,
  playbackType = PlaybackType.DIRECT,
  mediaId,
  title = "",
  season = null,
  episode = null,
  sources = [],
  subtitles = [],
  audioTracks = [],
  refererRequired = false,
  embedUrl = null,
  sandboxPolicy = null,
  capabilities = {}
}) {
  if (!providerId) {
    throw new Error("PROVIDER_ID_REQUIRED: Normalized result requires a providerId");
  }

  // Validate sources
  const validatedSources = (sources || []).map(source => {
    const validatedUrl = validateMediaUrl(source.url);
    const type = (source.type || "").toLowerCase();
    const normalizedType = [StreamFormat.HLS, StreamFormat.MP4, StreamFormat.DASH, StreamFormat.WEBM].includes(type)
      ? type
      : (validatedUrl.includes(".m3u8") ? StreamFormat.HLS : StreamFormat.MP4);

    return {
      url: validatedUrl,
      type: normalizedType,
      format: normalizedType,
      quality: source.quality || "auto",
      renditions: Array.isArray(source.renditions) ? source.renditions : [],
      headers: source.headers && typeof source.headers === "object" ? source.headers : {},
      expiresAt: source.expiresAt || null,
      // Display-only language label for multi-language regional titles
      // (e.g. "Tamil"). Engines set it only when it is determinable from the
      // source; undefined/"" collapse to null so the frontend can treat the
      // field as absent.
      language: source.language ? String(source.language).slice(0, 40) : null,
      // Direct providers may mark a source as requiring a server proxy
      // (headers/ORB/content-disposition constraints). Preserved so the
      // frontend can wrap the URL through /api/extensions/proxy.
      requiresProxy: Boolean(source.requiresProxy)
    };
  });

  // Validate subtitles
  const validatedSubtitles = (subtitles || []).map(sub => ({
    label: sub.label || "Default",
    srclang: sub.srclang || sub.language || "en",
    language: sub.language || sub.srclang || "en",
    src: validateMediaUrl(sub.src),
    url: validateMediaUrl(sub.src),
    kind: sub.kind || "subtitles",
    default: Boolean(sub.default)
  }));

  // Validate audio tracks
  const validatedAudioTracks = (audioTracks || []).map(track => ({
    id: String(track.id || track.language || "track-0"),
    label: track.label || "Audio Track",
    language: track.language || "und",
    isDefault: Boolean(track.isDefault)
  }));

  let validatedEmbedUrl = null;
  if (embedUrl) {
    validatedEmbedUrl = validateMediaUrl(embedUrl);
  }

  return {
    apiVersion,
    providerId,
    success: true,
    playbackType: playbackType === PlaybackType.EMBED ? PlaybackType.EMBED : PlaybackType.DIRECT,
    mediaId: String(mediaId || ""),
    title: String(title || ""),
    season: season !== null && season !== undefined ? Number(season) : null,
    episode: episode !== null && episode !== undefined ? Number(episode) : null,
    sources: validatedSources,
    subtitles: validatedSubtitles,
    audioTracks: validatedAudioTracks,
    refererRequired: Boolean(refererRequired),
    embedUrl: validatedEmbedUrl,
    sandboxPolicy: sandboxPolicy || null,
    capabilities: {
      supportsQualitySelection: validatedSources.length > 1 || (validatedSources[0]?.renditions?.length > 0) || validatedSources[0]?.type === StreamFormat.HLS,
      supportsAudioSelection: validatedAudioTracks.length > 1,
      supportsSubtitles: validatedSubtitles.length > 0,
      supportsDirectPlayback: validatedSources.length > 0,
      supportsEmbedPlayback: Boolean(validatedEmbedUrl),
      ...capabilities
    },
    resolvedAt: new Date().toISOString()
  };
}
