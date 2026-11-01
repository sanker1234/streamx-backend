import https from "https";
import http from "http";
import { extensionRegistry } from "../providers/extensionSystem/ExtensionRegistry.js";
import { validateSafeMediaProxyUrl, noteEngineReferencedHost, isAnyEmbedProxyEnvelope, isLanguageFilesRelayEnvelope } from "../providers/extensionSystem/NormalizedPlaybackSchema.js";

// Browser-like UA for the AnyEmbed relay envelope: their api/proxy edge
// rejects tool-like clients with 401 (probed 2026-10 with several UA shapes).
const ANYEMBED_PROXY_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

/**
 * GET /api/extensions
 * Returns all registered extensions and their capabilities.
 */
export async function listExtensions(req, res) {
  try {
    const list = extensionRegistry.list();
    res.json({
      success: true,
      count: list.length,
      extensions: list
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * GET /api/extensions/:id
 */
export async function getExtensionDetails(req, res) {
  try {
    const ext = extensionRegistry.get(req.params.id);
    if (!ext) {
      return res.status(404).json({ success: false, error: "Extension not found" });
    }
    res.json({
      success: true,
      extension: {
        id: ext.id,
        name: ext.name,
        version: ext.version,
        apiVersion: ext.apiVersion,
        description: ext.description,
        supportedTypes: ext.supportedTypes,
        enabled: ext.enabled,
        timeoutMs: ext.timeoutMs,
        lastHealthCheck: ext.lastHealthCheck
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * POST /api/extensions/:id/toggle
 * Body: { enabled: boolean }
 */
export async function toggleExtension(req, res) {
  try {
    const { enabled } = req.body;
    const newState = extensionRegistry.setEnabled(req.params.id, enabled);
    res.json({
      success: true,
      id: req.params.id,
      enabled: newState
    });
  } catch (err) {
    res.status(err.code === "NOT_FOUND" ? 404 : 500).json({ success: false, error: err.message });
  }
}

/**
 * GET /api/extensions/health
 * Runs health check on all extensions.
 */
export async function getHealthReport(req, res) {
  try {
    const report = await extensionRegistry.runAllHealthChecks();
    res.json({
      success: true,
      timestamp: new Date().toISOString(),
      report
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * GET /api/extensions/sources/:media/:id
 * Resolves normalized playback sources with automatic priority fallback.
 * Query params: provider, season, episode, lang, sub, format
 */
export async function resolvePlaybackSources(req, res) {
  try {
    const { media, id } = req.params;
    const { provider, season, episode, lang, sub, format, title, year } = req.query;

    if (!id || !media) {
      return res.status(400).json({ success: false, error: "media and id parameters required" });
    }

    if (!["movie", "tv", "anime"].includes(media.toLowerCase())) {
      return res.status(400).json({ success: false, error: "Invalid media type. Must be 'movie', 'tv', or 'anime'." });
    }

    const isTV = media.toLowerCase() === "tv";
    let parsedSeason = null;
    let parsedEpisode = null;

    if (isTV) {
      if (season === undefined || episode === undefined || isNaN(parseInt(season)) || isNaN(parseInt(episode)) || parseInt(season) <= 0 || parseInt(episode) <= 0) {
        return res.status(400).json({
          success: false,
          error: "INVALID_PARAMETERS",
          message: "TV content requires valid positive integers for both season and episode parameters."
        });
      }
      parsedSeason = parseInt(season);
      parsedEpisode = parseInt(episode);
    }

    const options = {
      mediaType: media.toLowerCase(),
      season: parsedSeason,
      episode: parsedEpisode,
      title: title || "",
      year: year || "",
      provider,
      server: req.query.server,
      lang,
      sub,
      format: format || "hls",
      // Frontend retries (player Retry button / server switch) send
      // refresh=1: engines must BYPASS their resolve cache and re-mint
      // upstream URLs — upstream signs them (~1h TTL) and CDNs throttle
      // minted URLs, so a cached resolve keeps replaying dead URLs.
      forceRefresh: req.query.refresh === "1" || req.query.refresh === "true"
    };

    const resolved = await extensionRegistry.resolvePlaybackWithFallback(provider, id, options);
    if (resolved && resolved.data) {
      return res.json({
        success: Boolean(resolved.success),
        media: resolved.data.media || {
          type: media.toLowerCase(),
          tmdbId: id,
          season: isTV ? parsedSeason : null,
          episode: isTV ? parsedEpisode : null
        },
        provider: resolved.providerId,
        providerName: resolved.providerName,
        playbackType: resolved.playbackType,
        sources: resolved.data.sources || [],
        embedUrl: resolved.data.embedUrl || null,
        nativePlayerUrl: resolved.data.nativePlayerUrl || null,
        subtitles: resolved.data.subtitles || [],
        audioTracks: resolved.data.audioTracks || [],
        error: resolved.data.error || null,
        message: resolved.data.message || null,
        availableEmbedProviders: resolved.data.availableEmbedProviders || []
      });
    }

    res.json(resolved);
  } catch (err) {
    console.error("[ExtensionController] resolvePlaybackSources failed:", err.message);
    const statusCode = err.code === "INVALID_PARAMETERS" || (err.message && err.message.includes("INVALID_PARAMETERS")) ? 400 : 500;
    res.status(statusCode).json({
      success: false,
      error: err.code || "RESOLUTION_FAILED",
      message: err.message,
      details: err.details || null
    });
  }
}

/**
 * GET /api/extensions/proxy
 * Relays media streams (m3u8, ts, mp4) with custom headers & CORS.
 * Enforces strict SSRF protection, private-network filtering, and safe redirect validation.
 */
export async function proxyMediaStream(req, res) {
  const { url, referer } = req.query;
  if (!url) {
    return res.status(400).json({ success: false, error: "Missing required 'url' parameter" });
  }

  // Express already decoded req.query once; a blind decodeURIComponent here
  // corrupts targets that legitimately contain percent-encodings (e.g. the
  // CinePro OMSS /v1/proxy?data=%7B... envelopes). Only decode when the raw
  // itself is not a usable absolute URL (tolerates double-encoded clients).
  function normaliseProxyTarget(raw) {
    try {
      const direct = new URL(raw);
      if (["http:", "https:"].includes(direct.protocol)) return raw;
    } catch (e) { /* not a URL — try decoding below */ }
    try {
      const decoded = decodeURIComponent(raw);
      const parsed = new URL(decoded);
      if (["http:", "https:"].includes(parsed.protocol)) return decoded;
    } catch (e) { /* keep raw */ }
    return raw;
  }

  // 1. SSRF and Open Proxy Validation
  let validatedUrl;
  try {
    validatedUrl = await validateSafeMediaProxyUrl(normaliseProxyTarget(url));
  } catch (err) {
    return res.status(403).json({ success: false, error: "FORBIDDEN_PROXY_TARGET: " + err.message });
  }

  const MAX_REDIRECTS = 3;

  async function doProxy(targetUrl, redirectCount = 0) {
    try {
      const target = new URL(targetUrl);
      const lib = target.protocol === "https:" ? https : http;

      // Relay range/language but NOT the client's browser fingerprint: the
      // media CDN's WAF serves 429 for spoofed-browser UAs and HTTP 428 for
      // real browser UAs, and only accepts tool-like clients (verified by a
      // probe matrix of direct + proxied requests). The proxy therefore
      // presents itself as a stable, declared streaming client.
      // EXCEPTION (verified by probe): the AnyEmbed relay envelope
      // (api.anyembed.xyz/api/proxy, the second Direct engine's upstream)
      // REJECTS tool-like UAs with 401 — it wants a browser-like UA. Its
      // envelope query already carries the per-stream origin/referer/headers
      // that its upstream needs, so only the UA is adjusted here. The Language
      // Files vault relay (p.111477.xyz/bulk?u=) behaves the same way
      // (probe-verified 401 "missing_origin" for tool-like UAs).
      const isBrowserUaEnvelope = isAnyEmbedProxyEnvelope(target) || isLanguageFilesRelayEnvelope(target);
      const reqHeaders = {
        "User-Agent": isBrowserUaEnvelope ? ANYEMBED_PROXY_USER_AGENT : "CineJoyStreamProxy/1.0",
        "Accept": "*/*"
      };
      if (req.headers.range) {
        reqHeaders["Range"] = req.headers.range;
      }
      if (req.headers["accept-language"]) reqHeaders["Accept-Language"] = req.headers["accept-language"];
      if (referer) reqHeaders["Referer"] = referer;

      const proxyReq = lib.request(targetUrl, { headers: reqHeaders, method: req.method || "GET" }, async (proxyRes) => {
        // Safe redirect handling
        if ([301, 302, 307, 308].includes(proxyRes.statusCode) && proxyRes.headers.location) {
          if (redirectCount >= MAX_REDIRECTS) {
            proxyRes.resume();
            return res.status(508).json({ success: false, error: "Too many redirects in stream proxy" });
          }

          let nextLoc = proxyRes.headers.location;
          try {
            nextLoc = new URL(nextLoc, targetUrl).href;
            const safeNext = await validateSafeMediaProxyUrl(nextLoc);
            proxyRes.resume();
            return doProxy(safeNext, redirectCount + 1);
          } catch (redErr) {
            proxyRes.resume();
            return res.status(403).json({ success: false, error: "Unsafe redirect target: " + redErr.message });
          }
        }

        // Forward status code and relevant headers with unrestricted CORS
        const headers = { ...proxyRes.headers };
        headers["access-control-allow-origin"] = "*";
        headers["access-control-allow-methods"] = "GET, HEAD, OPTIONS";
        headers["access-control-allow-headers"] = "*";
        delete headers["x-frame-options"];
        delete headers["content-security-policy"];
        // Forces-web-download dispositions (e.g. the movie-scraper CDN sends
        // "attachment;filename=...") break <video> loading via Chromium's
        // Opaque Response Blocking (ERR_BLOCKED_BY_ORB). Strip them.
        delete headers["content-disposition"];

        // ── HLS manifest re-nesting for engine envelopes ─────────────────
        // When the target is an engine envelope (e.g. the CinePro OMSS
        // /v1/proxy?data= blob or the AnyEmbed api/proxy?url=... envelope)
        // its manifest references variants/segments as absolute origin URLs
        // — either the engine's own origin (/v1/proxy?data=...) or the
        // aggregator's relay host (api.anyembed.xyz/api/proxy?...) — neither
        // of which is reachable from the browser. hls.js resolves references
        // against the manifest URL (our relay route), so rewrite every
        // manifest reference to loop back through THIS relay: server-side
        // fetch, zero CORS, and the operator's deployment IP benefits from
        // any upstream allowlisting.
        const ct = String(headers["content-type"] || "").toLowerCase();
        const isOmssEnvelopeTarget = target.pathname === "/v1/proxy" && target.searchParams.has("data");
        const isAnyEmbedEnvelopeTarget = isAnyEmbedProxyEnvelope(target);
        const isEnvelopeTarget = isOmssEnvelopeTarget || isAnyEmbedEnvelopeTarget;
        const isManifest = ct.includes("mpegurl") || ct.includes("m3u8");
        if (isManifest && !headers["content-encoding"]) {
          const chunks = [];
          let size = 0;
          proxyRes.on("data", (c) => { size += c.length; if (size <= 6 * 1024 * 1024) chunks.push(c); else proxyRes.destroy(); });
          proxyRes.on("end", () => {
            try {
              const body = Buffer.concat(chunks).toString("utf8");
              const origin = `${target.protocol}//${target.host}`; // engine base, e.g. http://127.0.0.1:3210
              // The manifest subject's origin (inside the envelope): relative
              // blob paths in the body resolve against THIS, while the
              // engine's own `/v1/proxy?data=` lines resolve against origin.
              let innerOrigin = origin;
              try {
                let innerUrl = null;
                if (isOmssEnvelopeTarget) {
                  const dataParam = target.searchParams.get("data");
                  const inner = dataParam ? JSON.parse(dataParam) : null;
                  if (inner && typeof inner.url === "string") innerUrl = inner.url;
                } else if (isAnyEmbedEnvelopeTarget) {
                  innerUrl = target.searchParams.get("url");
                }
                if (innerUrl) {
                  const iu = new URL(innerUrl);
                  innerOrigin = `${iu.protocol}//${iu.host}`;
                }
              } catch (e) { /* envelope undecodable → engine-origin fallback */ }
              const relayBase = `${req.protocol}://${req.headers.host || target.host}/api/extensions/proxy?url=`;
              const relay = (abs) => relayBase + encodeURIComponent(abs);
              const looksHls = body.includes("#EXTM3U") || body.includes("EXT-X-STREAM-INF");
              if (!looksHls) {
                // Not a playlist after all — stream as-is.
                res.writeHead(proxyRes.statusCode, headers);
                return res.end(body); // buffer is small; safe
              }
              // Only trusted engine envelopes get re-nested: rewriting an
              // ordinary (already directly playable) manifest could corrupt
              // its absolute references. For envelopes, every referenced
              // origin outside the engine itself is recorded so the gate
              // admits the follow-up variant/segment relays.
              if (!isEnvelopeTarget) {
                res.writeHead(proxyRes.statusCode, headers);
                return res.end(body);
              }
              const toAbsolute = (ref) => {
                if (ref.startsWith("http")) return ref;
                // Engine-authored envelope line → engine origin; any other
                // relative path → the manifest subject's origin.
                const base = ref.includes("/v1/proxy?data=") ? origin : innerOrigin;
                return base + (ref.startsWith("/") ? ref : target.pathname.replace(/[^/]*$/, "/") + ref);
              };
              const rewritten = body.split("\n").map((line) => {
                // URI="..." attributes inside #EXT-X-MEDIA / #EXT-X-I-FRAME... lines
                const uriAttr = line.match(/URI="([^"]+)"/);
                if (uriAttr) {
                  const abs = toAbsolute(uriAttr[1]);
                  try { const ref = new URL(abs); if (ref.host !== target.host) noteEngineReferencedHost(ref.hostname); } catch (e) {}
                  return line.replace(`URI="${uriAttr[1]}"`, `URI="${relay(abs)}"`);
                }
                const t = line.trim();
                if (!t || t.startsWith("#")) return line;
                const abs = toAbsolute(t);
                try { const ref = new URL(abs); if (ref.host !== target.host) noteEngineReferencedHost(ref.hostname); } catch (e) {}
                return relay(abs);
              }).join("\n");
              headers["content-length"] = Buffer.byteLength(rewritten);
              res.writeHead(proxyRes.statusCode, headers);
              res.end(rewritten);
            } catch (rwErr) {
              if (!res.headersSent) {
                res.status(502).json({ success: false, error: "Manifest rewrite failed: " + rwErr.message });
              }
            }
          });
          return;
        }

        res.writeHead(proxyRes.statusCode, headers);
        proxyRes.pipe(res);
      });

      // Strict timeout protection against hanging upstream
      proxyReq.setTimeout(8000, () => {
        proxyReq.destroy();
        if (!res.headersSent) {
          res.status(504).json({ success: false, error: "Stream proxy upstream timeout" });
        }
      });

      proxyReq.on("error", (err) => {
        if (!res.headersSent) {
          res.status(502).json({ success: false, error: "Stream relay failed: " + err.message });
        }
      });

      proxyReq.end();
    } catch (err) {
      if (!res.headersSent) {
        res.status(500).json({ success: false, error: err.message });
      }
    }
  }

  doProxy(validatedUrl, 0);
}

