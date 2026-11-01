// streamx-backend/providers/extensionSystem/SourceProbe.js
import https from "https";
import http from "http";
import { isPrivateOrReservedHost } from "./NormalizedPlaybackSchema.js";

/**
 * Probes a candidate media stream URL before presenting it to the client.
 * Verifies that the URL is reachable, returns HTTP 200 or 206, has video or HLS
 * content-type, does not redirect to private IP addresses, and is not an HTML error page.
 *
 * @param {string} url - Target media stream URL
 * @param {Object} [options]
 * @param {number} [options.maxRedirects=3]
 * @param {number} [options.timeoutMs=5000]
 * @returns {Promise<{ ok: boolean, status?: number, contentType?: string, finalUrl?: string, error?: string }>}
 */
export async function probeMediaStream(url, options = {}) {
  const maxRedirects = options.maxRedirects ?? 3;
  const timeoutMs = options.timeoutMs ?? 5000;

  return new Promise((resolve) => {
    function doProbe(targetUrl, redirectCount) {
      if (redirectCount > maxRedirects) {
        return resolve({ ok: false, error: "TOO_MANY_REDIRECTS" });
      }

      let parsed;
      try {
        parsed = new URL(targetUrl);
      } catch (e) {
        return resolve({ ok: false, error: "INVALID_URL: " + e.message });
      }

      // Enforce SSRF safety on destination host
      if (isPrivateOrReservedHost(parsed.hostname)) {
        return resolve({ ok: false, error: "FORBIDDEN_HOST: Destination is private or loopback" });
      }

      const client = parsed.protocol === "https:" ? https : http;

      const reqHeaders = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        "Accept": "*/*",
        "Range": "bytes=0-1024"
      };

      const req = client.request(targetUrl, {
        method: "HEAD",
        headers: reqHeaders,
        timeout: timeoutMs
      }, (res) => {
        // Safe redirect following
        if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location) {
          try {
            const nextLoc = new URL(res.headers.location, targetUrl).href;
            res.resume();
            return doProbe(nextLoc, redirectCount + 1);
          } catch (redErr) {
            res.resume();
            return resolve({ ok: false, error: "INVALID_REDIRECT_LOCATION" });
          }
        }

        const ct = (res.headers["content-type"] || "").toLowerCase();
        const isHtml = ct.includes("text/html");
        const isAudioOnly = ct.startsWith("audio/") && !ct.includes("mpegurl");
        const isVideo = ct.includes("video/") || ct.includes("mpegurl") || ct.includes("application/octet-stream");
        const statusOk = res.statusCode === 200 || res.statusCode === 206;

        res.resume();

        if (!statusOk) {
          return resolve({
            ok: false,
            status: res.statusCode,
            error: `HTTP_STATUS_${res.statusCode}`
          });
        }

        if (isHtml) {
          return resolve({
            ok: false,
            status: res.statusCode,
            contentType: ct,
            error: "HTML_RESPONSE_NOT_MEDIA"
          });
        }

        if (isAudioOnly) {
          return resolve({
            ok: false,
            status: res.statusCode,
            contentType: ct,
            error: "AUDIO_ONLY_STREAM_REJECTED"
          });
        }

        if (!isVideo && !targetUrl.includes(".m3u8") && !targetUrl.includes(".mp4")) {
          return resolve({
            ok: false,
            status: res.statusCode,
            contentType: ct,
            error: "UNSUPPORTED_MEDIA_CONTENT_TYPE"
          });
        }

        return resolve({
          ok: true,
          status: res.statusCode,
          contentType: ct,
          finalUrl: targetUrl
        });
      });

      req.on("error", (err) => resolve({ ok: false, error: err.message }));
      req.on("timeout", () => {
        req.destroy();
        resolve({ ok: false, error: "TIMEOUT" });
      });
      req.end();
    }

    doProbe(url, 0);
  });
}
