// streamx-backend/providers/weebCentralReaderProvider.js
//
// ReaderProvider implementation for WeebCentral (weebcentral.com).
// Largest complete manga, manhwa, and comic archive with over 45,000 titles.
// Zero Cloudflare challenges, full uncompressed official and scanlation panel images (planeptune CDN).

import { ReaderProvider } from "./base/ReaderProvider.js";
import axios from "axios";

const BASE_URL = "https://weebcentral.com";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export class WeebCentralReaderProvider extends ReaderProvider {
  constructor() {
    super("weebcentral");
    this._chapterMangaMap = new Map();
    this._detailsCache = new Map();
    this._client = axios.create({
      baseURL: BASE_URL,
      timeout: 15000,
      headers: {
        "User-Agent": UA,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
      }
    });
  }

  _parseChapterNum(str) {
    if (typeof str === "number" && !isNaN(str)) return str;
    const match = String(str || "").match(/(?:ch(?:apter)?\.?\s*|#\s*)?(\d+(\.\d+)?)/i);
    return match ? parseFloat(match[1]) : 0;
  }

  /**
   * Search WeebCentral for manga/manhwa titles
   */
  async search(query = "", page = 1) {
    try {
      if (!query || !query.trim()) return { results: [], page, total: 0, provider: "weebcentral" };

      const searchUrl = `/search/data?author=&text=${encodeURIComponent(query.trim())}&sort=Best+Match&order=Ascending&official=Any&anime=Any&adult=Any&display_mode=Full+Display`;
      const res = await this._client.get(searchUrl);
      const html = res.data;
      if (typeof html !== "string") return { results: [], page, total: 0, provider: "weebcentral" };

      // Parse series cards
      const seriesRegex = /<article[^>]*>[\s\S]*?<a[^>]*href="https:\/\/weebcentral\.com\/series\/([^/]+)\/[^"]*"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<img[^>]*src="([^"]+)"[^>]*>[\s\S]*?<\/article>/gi;
      const results = [];
      let match;

      while ((match = seriesRegex.exec(html)) !== null) {
        const id = match[1].trim();
        let titleRaw = match[2].replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
        // Remove leading "Official" if badge was parsed
        if (titleRaw.startsWith("Official ")) titleRaw = titleRaw.replace(/^Official\s+/, "");
        const cover = match[3].trim();
        results.push({
          id,
          title: titleRaw,
          englishTitle: titleRaw,
          cover,
          poster: cover,
          type: "manga",
          medium: "Comic",
          status: "Ongoing",
          provider: "weebcentral"
        });
      }

      // Fallback simpler regex if article structure varies
      if (results.length === 0) {
        const fallbackRegex = /href="https:\/\/weebcentral\.com\/series\/([^/]+)\/[^"]*"[^>]*>([^<]+)<\/a>/gi;
        let fbMatch;
        const seen = new Set();
        while ((fbMatch = fallbackRegex.exec(html)) !== null) {
          const id = fbMatch[1].trim();
          const title = fbMatch[2].trim();
          if (!seen.has(id) && title && !title.toLowerCase().includes("read")) {
            seen.add(id);
            results.push({
              id,
              title,
              englishTitle: title,
              cover: "",
              poster: "",
              type: "manga",
              medium: "Comic",
              status: "Ongoing",
              provider: "weebcentral"
            });
          }
        }
      }

      return {
        results,
        page,
        total: results.length,
        provider: "weebcentral"
      };
    } catch (err) {
      console.warn(`[WeebCentralReaderProvider] Search failed for '${query}':`, err.message);
      return { results: [], page, total: 0, provider: "weebcentral" };
    }
  }

  /**
   * Fetch full details, chapters, and scanlators for a manga
   */
  async details(id) {
    const cached = this._detailsCache.get(id);
    if (cached && (Date.now() - cached.timestamp < 15 * 60 * 1000)) {
      return cached.data;
    }

    try {
      let seriesId = id;
      // If id is not a standard WeebCentral ID (e.g. searching by title)
      if (!/^[0-9A-Z]{26}$/i.test(id)) {
        const sRes = await this.search(id, 1);
        if (!sRes.results.length) {
          throw new Error(`Manga '${id}' not found on WeebCentral`);
        }
        seriesId = sRes.results[0].id;
      }

      // Fetch series page for metadata
      const res = await this._client.get(`/series/${seriesId}`);
      const html = res.data;
      if (typeof html !== "string") throw new Error(`Invalid HTML from WeebCentral for ${seriesId}`);

      // Extract Title
      const titleMatch = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
      const title = titleMatch ? titleMatch[1].replace(/<[^>]+>/g, "").trim() : "Untitled";

      // Extract Description / Synopsis
      const descMatch = html.match(/<p\s+class="[^"]*leading-relaxed[^"]*"[^>]*>([\s\S]*?)<\/p>/i);
      const synopsis = descMatch ? descMatch[1].replace(/<[^>]+>/g, "").trim() : "";

      // Extract Cover
      const coverMatch = html.match(/<img[^>]*class="[^"]*rounded[^"]*"[^>]*src="([^"]+)"/i);
      const cover = coverMatch ? coverMatch[1].trim() : "";

      // Fetch full chapter list via htmx endpoint
      const chRes = await this._client.get(`/series/${seriesId}/full-chapter-list`, {
        headers: { "HX-Request": "true" }
      });
      const chHtml = chRes.data;
      const chapters = [];
      const scanlatorsSet = new Set();

      if (typeof chHtml === "string") {
        const rowRegex = /<a[^>]*href="\/chapters\/([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
        let rMatch;
        while ((rMatch = rowRegex.exec(chHtml)) !== null) {
          const chId = rMatch[1].trim();
          const inner = rMatch[2];
          
          // Extract title/chapter string (e.g. "Chapter 200")
          const chNumMatch = inner.match(/<span[^>]*>(Chapter\s*[^<]+)<\/span>/i) || inner.match(/Chapter\s*\d+(\.\d+)?/i);
          const chTitle = chNumMatch ? (chNumMatch[1] || chNumMatch[0]).trim() : "Chapter";
          const num = this._parseChapterNum(chTitle);

          // Extract date
          const dateMatch = inner.match(/datetime="([^"]+)"/i);
          const uploadedAt = dateMatch ? dateMatch[1] : null;

          // Determine scanlator/group badge
          let group = "Official";
          if (inner.includes("chapter-badge-fan.svg")) group = "Fan Scan";
          else if (inner.includes("chapter-badge-official.svg")) group = "Official";
          scanlatorsSet.add(group);

          this._chapterMangaMap.set(chId, seriesId);

          chapters.push({
            id: chId,
            number: num,
            title: chTitle,
            uploadedAt,
            scanlatorId: group,
            scanlatorName: group,
            group,
            groups: [group]
          });
        }
      }

      // Sort ascending by chapter number
      chapters.sort((a, b) => a.number - b.number);

      const scanlators = Array.from(scanlatorsSet).map(s => ({ id: s, name: s }));

      const result = {
        id: seriesId,
        title,
        englishTitle: title,
        synopsis,
        cover,
        poster: cover,
        status: "Ongoing",
        type: "manga",
        medium: "Comic",
        genres: [],
        totalChapters: chapters.length,
        chapters,
        scanlators: scanlators.length > 0 ? scanlators : [{ id: "Official", name: "Official" }],
        provider: "weebcentral"
      };

      this._detailsCache.set(id, { data: result, timestamp: Date.now() });
      if (seriesId !== id) {
        this._detailsCache.set(seriesId, { data: result, timestamp: Date.now() });
      }

      return result;
    } catch (err) {
      console.warn(`[WeebCentralReaderProvider] details failed for '${id}':`, err.message);
      throw err;
    }
  }

  /**
   * Fetch chapter list for a manga
   */
  async chapters(id, options = {}) {
    const target = options.title || id;
    const details = await this.details(target);
    let chapters = details.chapters || [];

    if (options.group && options.group !== "all") {
      const targetGroup = options.group.toLowerCase();
      chapters = chapters.filter(c => (c.scanlatorName || "").toLowerCase().includes(targetGroup) || (c.group || "").toLowerCase().includes(targetGroup));
    }

    if (options.sort === "desc") {
      chapters.sort((a, b) => b.number - a.number);
    } else {
      chapters.sort((a, b) => a.number - b.number);
    }

    return {
      id,
      chapters,
      page: options.page || 1,
      totalPages: 1,
      totalChapters: chapters.length,
      provider: "weebcentral"
    };
  }

  /**
   * Fetch pages for a chapter
   */
  async chapterPages(chapterId, mangaId) {
    try {
      const res = await this._client.get(`/chapters/${chapterId}/images?is_prev=False&current_page=1&reading_style=long_strip`, {
        headers: { "HX-Request": "true" }
      });
      const html = res.data;
      if (typeof html !== "string") throw new Error("Invalid chapter HTML response from WeebCentral");

      const imgRegex = /<img[^>]*src="([^"]+)"/gi;
      const pages = [];
      let imgMatch;
      let count = 0;

      while ((imgMatch = imgRegex.exec(html)) !== null) {
        const url = imgMatch[1].trim();
        // Skip svgs or icons
        if (url.endsWith(".svg") || url.includes("/static/")) continue;
        count++;
        pages.push({
          number: count,
          url,
          width: 0,
          height: 0,
          scrambled: false
        });
      }

      const resolvedMangaId = mangaId || this._chapterMangaMap.get(chapterId) || null;

      return {
        chapterId,
        mangaId: resolvedMangaId,
        pages,
        total: pages.length,
        provider: "weebcentral"
      };
    } catch (err) {
      console.warn(`[WeebCentralReaderProvider] chapterPages failed for '${chapterId}':`, err.message);
      return {
        chapterId,
        mangaId: mangaId || null,
        pages: [],
        total: 0,
        provider: "weebcentral",
        error: err.message
      };
    }
  }

  async healthCheck() {
    const t0 = Date.now();
    try {
      const res = await this._client.get("/", { timeout: 8000 });
      return {
        ok: res.status === 200,
        latencyMs: Date.now() - t0
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - t0,
        error: err.message
      };
    }
  }

  supportsScanGroups() {
    return true;
  }
}
