// streamx-backend/providers/upstreamScrapers/CloudstreamExtractors.js
//
// CloudStream 3 / Phisher Extractor Suite for CineJoy / StreamX.
// Reverse engineered & adapted from CloudStream's ExtractorApi (Kotlin)
// and phisher98's Hindi & English provider extractors.
//
// Handles:
// 1. HubCloud (FSL, S3, BuzzServer, 10Gbps CDN)
// 2. VideoSeed / VideoLeech (Workers.dev API link resolution)
// 3. PixelDrain Direct Media Stream
// 4. SID Multi-Step Form Token Unwrapping (_wp_http, _wp_http2, dynamic JS cookies)

const cheerio = require('cheerio-without-node-native');

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

/**
 * Generic request helper with timeout and common headers
 */
async function request(url, options = {}) {
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs || 10000;
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const headers = {
      'User-Agent': USER_AGENT,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      ...(options.headers || {}),
    };

    const resp = await fetch(url, {
      ...options,
      headers,
      signal: controller.signal,
    });
    return resp;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * ── 1. VideoSeed / VideoLeech Extractor ────────────────────────────────────
 * Resolves video-seed.pro and video-leech.pro links to fast workers.dev CDN URLs
 */
async function extractVideoSeed(url) {
  try {
    const parsed = new URL(url);
    const keys = parsed.searchParams.get('url');
    if (!keys) return null;

    const apiUrl = `${parsed.origin}/api`;
    const formData = new URLSearchParams();
    formData.append('keys', keys);

    const resp = await request(apiUrl, {
      method: 'POST',
      body: formData,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'x-token': parsed.hostname,
      },
    });

    if (!resp.ok) return null;
    const json = await resp.json();
    if (json && json.url) {
      let finalUrl = json.url;
      // Encode spaces properly for Cloudflare worker stream relays
      if (finalUrl.includes('workers.dev')) {
        const parts = finalUrl.split('/');
        const fname = parts[parts.length - 1];
        parts[parts.length - 1] = fname.replace(/\s+/g, '%20');
        finalUrl = parts.join('/');
      }
      return {
        name: 'VideoSeed Cloud CDN',
        url: finalUrl,
        quality: '1080p',
        type: finalUrl.includes('.m3u8') ? 'hls' : 'mp4',
        requiresProxy: false,
      };
    }
  } catch (err) {
    console.warn(`[CloudstreamExtractors] VideoSeed extraction failed: ${err.message}`);
  }
  return null;
}

/**
 * ── 2. PixelDrain Extractor ───────────────────────────────────────────────
 * Converts pixeldrain.com/u/{id} into direct stream API endpoint
 */
function extractPixelDrain(url) {
  try {
    const match = String(url).match(/pixeldrain\.com\/[ul]\/([a-zA-Z0-9]+)/i);
    if (match && match[1]) {
      const fileId = match[1];
      const directStreamUrl = `https://pixeldrain.com/api/file/${fileId}`;
      return {
        name: 'PixelDrain Direct Stream',
        url: directStreamUrl,
        quality: '1080p',
        type: 'mp4',
        requiresProxy: false,
      };
    }
  } catch {}
  return null;
}

/**
 * ── 3. HubCloud Extractor ─────────────────────────────────────────────────
 * Replicates CloudStream HubCloud extractor: parses HubCloud intermediate page
 * and resolves FSL, S3, Buzz, 10Gbps and PixelDrain direct sources.
 */
async function extractHubCloud(hubUrl, qualityHint = '1080p') {
  const streams = [];
  try {
    const resp = await request(hubUrl, { timeoutMs: 10000 });
    if (!resp.ok) return streams;
    const html = await resp.text();
    const $ = cheerio.load(html);

    // Check for Instant Download (VideoSeed) button on HubCloud page
    const instantMatch = html.match(/href="([^"]*(?:video-seed\.pro|video-leech\.pro)[^"]*)"/i);
    if (instantMatch && instantMatch[1]) {
      const seedRes = await extractVideoSeed(instantMatch[1]);
      if (seedRes) {
        streams.push({
          ...seedRes,
          name: `HubCloud Instant CDN · ${qualityHint}`,
          quality: qualityHint,
        });
      }
    }

    // Extract all server anchors
    const anchorList = $('a[href]').toArray();
    for (const el of anchorList) {
      const href = $(el).attr('href') || '';
      const text = $(el).text().trim();

      // PixelDrain server link
      if (/pixeldrain\.com/i.test(href)) {
        const pd = extractPixelDrain(href);
        if (pd) {
          streams.push({
            ...pd,
            name: `HubCloud PixelDrain · ${qualityHint}`,
            quality: qualityHint,
          });
        }
      }

      // FSL Server direct stream
      if (/FSL/i.test(text) || /fsl/i.test(href)) {
        streams.push({
          name: `HubCloud FSL Server · ${qualityHint}`,
          url: href,
          quality: qualityHint,
          type: href.includes('.m3u8') ? 'hls' : 'mp4',
          requiresProxy: true,
          headers: { Referer: hubUrl },
        });
      }

      // S3 Fast Server
      if (/S3/i.test(text) || /s3/i.test(href)) {
        streams.push({
          name: `HubCloud S3 Server · ${qualityHint}`,
          url: href,
          quality: qualityHint,
          type: href.includes('.m3u8') ? 'hls' : 'mp4',
          requiresProxy: true,
          headers: { Referer: hubUrl },
        });
      }

      // 10Gbps Fast Server
      if (/10Gbps/i.test(text)) {
        streams.push({
          name: `HubCloud 10Gbps CDN · ${qualityHint}`,
          url: href,
          quality: qualityHint,
          type: href.includes('.m3u8') ? 'hls' : 'mp4',
          requiresProxy: true,
          headers: { Referer: hubUrl },
        });
      }
    }
  } catch (err) {
    console.warn(`[CloudstreamExtractors] HubCloud extraction warning: ${err.message}`);
  }
  return streams;
}

/**
 * ── 4. Dynamic SID Link Unwrapper ──────────────────────────────────────────
 * Solves multi-step token forms (such as en.thenaukriadda.in, tech.unblockedgames.world,
 * tech.examzculture.in) to uncover the final DriveLeech / HubCloud / VideoSeed links.
 */
async function resolveSidLink(sidUrl) {
  try {
    const origin = new URL(sidUrl).origin;

    // Step 0: Get landing form with _wp_http
    const r0 = await request(sidUrl, { timeoutMs: 8000 });
    if (!r0.ok) return null;
    const html0 = await r0.text();

    const wpHttpMatch = html0.match(/<input[^>]*name="_wp_http"[^>]*value="([^"]*)"[^>]*>/i);
    const actionMatch = html0.match(/<form[^>]*id="landing"[^>]*action="([^"]*)"[^>]*>/i);

    if (!wpHttpMatch || !actionMatch) return null;

    const wpHttp = wpHttpMatch[1];
    const actionUrl = actionMatch[1];

    // Step 1: POST to first form action
    const step1Data = new URLSearchParams({ _wp_http: wpHttp });
    const r1 = await request(actionUrl, {
      method: 'POST',
      body: step1Data,
      headers: {
        Referer: sidUrl,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
    });
    if (!r1.ok) return null;
    const html1 = await r1.text();

    // Step 2: Extract verification form (_wp_http2 + token)
    const action2Match = html1.match(/<form[^>]*id="landing"[^>]*action="([^"]*)"[^>]*>/i);
    const wpHttp2Match = html1.match(/<input[^>]*name="_wp_http2"[^>]*value="([^"]*)"[^>]*>/i);
    const tokenMatch = html1.match(/<input[^>]*name="token"[^>]*value="([^"]*)"[^>]*>/i);

    if (!action2Match) return null;

    const action2Url = action2Match[1];
    const wpHttp2 = wpHttp2Match ? wpHttp2Match[1] : '';
    const token = tokenMatch ? tokenMatch[1] : '';

    // Step 3: POST verification
    const step2Data = new URLSearchParams({ _wp_http2: wpHttp2, token });
    const r2 = await request(action2Url, {
      method: 'POST',
      body: step2Data,
      headers: {
        Referer: r1.url,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
    });
    if (!r2.ok) return null;
    const html2 = await r2.text();

    // Step 4: Extract dynamic cookie and link path
    const cookieMatch = html2.match(/s_343\('([^']+)',\s*'([^']+)'/);
    const linkMatch = html2.match(/c\.setAttribute\("href",\s*"([^"]+)"\)/);

    if (!linkMatch || !cookieMatch) return null;

    const finalLinkPath = linkMatch[1].trim();
    const cookieHeader = `${cookieMatch[1].trim()}=${cookieMatch[2].trim()}`;
    const finalUrl = new URL(finalLinkPath, origin).href;

    // Step 5: Make final request with cookie
    const rFinal = await request(finalUrl, {
      headers: {
        Referer: r2.url,
        Cookie: cookieHeader,
      },
    });
    if (!rFinal.ok) return null;
    const htmlFinal = await rFinal.text();

    // Step 6: Extract refresh URL
    const metaRefreshMatch = htmlFinal.match(/<meta[^>]*http-equiv="refresh"[^>]*content="[^"]*url=([^"]*)"[^>]*>/i);
    if (metaRefreshMatch && metaRefreshMatch[1]) {
      return metaRefreshMatch[1].replace(/['"]/g, '').trim();
    }
  } catch (err) {
    console.warn(`[CloudstreamExtractors] SID unwrapping notice: ${err.message}`);
  }
  return null;
}

/**
 * ── 5. GDFlix / FastCloud Extractor ───────────────────────────────────────
 */
async function extractGDFlix(url, qualityHint = '1080p') {
  try {
    const resp = await request(url, { timeoutMs: 8000 });
    if (!resp.ok) return [];
    const html = await resp.text();
    const $ = cheerio.load(html);

    const streams = [];
    $('a[href]').each((_, el) => {
      const href = $(el).attr('href') || '';
      const text = $(el).text().trim();
      if (/pixeldrain\.com/i.test(href)) {
        const pd = extractPixelDrain(href);
        if (pd) streams.push({ ...pd, name: `GDFlix PixelDrain · ${qualityHint}` });
      } else if (/\.(m3u8|mp4|mkv)/i.test(href)) {
        streams.push({
          name: `GDFlix Direct · ${qualityHint}`,
          url: href,
          quality: qualityHint,
          type: href.includes('.m3u8') ? 'hls' : 'mp4',
          requiresProxy: true,
          headers: { Referer: url },
        });
      }
    });
    return streams;
  } catch (err) {
    console.warn(`[CloudstreamExtractors] GDFlix extractor notice: ${err.message}`);
    return [];
  }
}

/**
 * ── 6. StreamWish / VidHide / FileLions Extractor ─────────────────────────
 */
async function extractStreamWish(url, qualityHint = '1080p') {
  try {
    const resp = await request(url, { timeoutMs: 8000, headers: { Referer: url } });
    if (!resp.ok) return [];
    const html = await resp.text();

    const m3u8Match = html.match(/(?:file|source|src):\s*["']([^"']*\.m3u8[^"']*)["']/i) ||
                      html.match(/["'](https?:\/\/[^"']*\.m3u8[^"']*)["']/i);
    if (m3u8Match && m3u8Match[1]) {
      return [{
        name: `StreamWish HLS · ${qualityHint}`,
        url: m3u8Match[1],
        quality: qualityHint,
        type: 'hls',
        requiresProxy: true,
        headers: { Referer: url },
      }];
    }
  } catch (err) {
    console.warn(`[CloudstreamExtractors] StreamWish extractor notice: ${err.message}`);
  }
  return [];
}

/**
 * ── 7. Voe.sx Extractor ──────────────────────────────────────────────────
 */
async function extractVoe(url, qualityHint = '1080p') {
  try {
    const resp = await request(url, { timeoutMs: 8000 });
    if (!resp.ok) return [];
    const html = await resp.text();

    const hlsMatch = html.match(/["'](https?:\/\/[^"']*\.m3u8[^"']*)["']/i) ||
                     html.match(/prompt\([^,]+,\s*["']([^"']+)["']/i);
    if (hlsMatch && hlsMatch[1]) {
      return [{
        name: `Voe HLS · ${qualityHint}`,
        url: hlsMatch[1],
        quality: qualityHint,
        type: 'hls',
        requiresProxy: true,
        headers: { Referer: url },
      }];
    }
  } catch (err) {
    console.warn(`[CloudstreamExtractors] Voe extractor notice: ${err.message}`);
  }
  return [];
}

/**
 * Master Extractor: takes any intermediate or direct link from a scraper
 * and returns normalized playable streams.
 */
async function resolveAnyExtractorLink(url, qualityHint = '1080p') {
  if (!url || typeof url !== 'string') return [];
  const trimmed = url.trim();

  // Case 1: VideoSeed / VideoLeech
  if (/video-seed\.pro|video-leech\.pro/i.test(trimmed)) {
    const s = await extractVideoSeed(trimmed);
    return s ? [s] : [];
  }

  // Case 2: PixelDrain
  if (/pixeldrain\.com/i.test(trimmed)) {
    const s = extractPixelDrain(trimmed);
    return s ? [s] : [];
  }

  // Case 3: HubCloud
  if (/hubcloud\./i.test(trimmed)) {
    return await extractHubCloud(trimmed, qualityHint);
  }

  // Case 4: GDFlix / FastCloud / Sharer
  if (/gdflix|fastcloud|sharer\.pw|drivehub/i.test(trimmed)) {
    return await extractGDFlix(trimmed, qualityHint);
  }

  // Case 5: StreamWish / VidHide / FileLions
  if (/streamwish|vidhide|filelions|wishembed/i.test(trimmed)) {
    return await extractStreamWish(trimmed, qualityHint);
  }

  // Case 6: Voe
  if (/voe\.sx|voe-network/i.test(trimmed)) {
    return await extractVoe(trimmed, qualityHint);
  }

  // Case 7: SID Link Protector
  if (/[?&]sid=/i.test(trimmed)) {
    const unwrapped = await resolveSidLink(trimmed);
    if (unwrapped) {
      return await resolveAnyExtractorLink(unwrapped, qualityHint);
    }
  }

  // Case 8: Direct Media URL (.m3u8 or .mp4)
  if (/\.(m3u8|mp4|mkv)(\?.*)?$/i.test(trimmed)) {
    return [
      {
        name: `Direct Media Stream · ${qualityHint}`,
        url: trimmed,
        quality: qualityHint,
        type: trimmed.includes('.m3u8') ? 'hls' : 'mp4',
        requiresProxy: false,
      },
    ];
  }

  return [];
}

module.exports = {
  extractVideoSeed,
  extractPixelDrain,
  extractHubCloud,
  extractGDFlix,
  extractStreamWish,
  extractVoe,
  resolveSidLink,
  resolveAnyExtractorLink,
};

