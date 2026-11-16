// streamx-backend/providers/mangaPillReaderProvider.js
//
// ReaderProvider implementation for MangaPill (mangapill.com).
// Highly reliable, non-Cloudflare blocked on datacenters/Render, with extensive coverage
// of Manga, Manhwa, and Webtoons, including all chapters and full graphic panels.

import { ReaderProvider } from "./base/ReaderProvider.js";
import axios from "axios";

const BASE_URL = "https://mangapill.com";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export class MangaPillReaderProvider extends ReaderProvider {
  constructor() {
    super("mangapill");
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

  _parseScanlator(str) {
    const raw = String(str || "");
    const groupMatch = raw.match(/Group\s*(\d+|[A-Za-z0-9_-]+)/i);
    if (groupMatch) return `Group ${groupMatch[1]}`;
    if (raw.toLowerCase().includes("asura")) return "AsuraScans";
    if (raw.toLowerCase().includes("flame")) return "FlameComics";
    if (raw.toLowerCase().includes("reaper")) return "ReaperScans";
    return "MangaPill Scan";
  }

  /**
   * Search for titles on MangaPill
   */
  async search(query = "", page = 1) {
    try {
      if (!query || !query.trim()) return { results: [], page, total: 0, provider: "mangapill" };

      const res = await this._client.get(`/search?q=${encodeURIComponent(query.trim())}`);
      const html = res.data;
      if (typeof html !== "string") return { results: [], page, total: 0, provider: "mangapill" };

      // Matches card blocks
      const cardRegex = /<a\s+href="\/manga\/([^"]+)"[^>]*>[\s\S]*?<img\s+[^>]*data-src="([^"]+)"[^>]*>[\s\S]*?<div[^>]*>([^<]+)<\/div>/gi;
      const results = [];
      let match;

      while ((match = cardRegex.exec(html)) !== null) {
        const id = match[1].trim();
        const cover = match[2].trim();
        const title = match[3].trim();
        results.push({
          id,
          title,
          englishTitle: title,
          cover,
          poster: cover,
          type: "manga",
          medium: "Comic",
          status: "Ongoing",
          provider: "mangapill"
        });
      }

      return {
        results,
        page,
        total: results.length,
        provider: "mangapill"
      };
    } catch (err) {
      console.warn(`[MangaPillReaderProvider] Search failed for '${query}':`, err.message);
      return { results: [], page, total: 0, provider: "mangapill" };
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
      let mangaId = id;
      // If id is not formatted as 'number/slug' (e.g. searching by title)
      if (!id.includes("/")) {
        const sRes = await this.search(id, 1);
        if (!sRes.results.length) {
          throw new Error(`Manga '${id}' not found on MangaPill`);
        }
        mangaId = sRes.results[0].id;
      }

      const res = await this._client.get(`/manga/${mangaId}`);
      const html = res.data;
      if (typeof html !== "string") throw new Error(`Invalid HTML response from MangaPill for ${mangaId}`);

      // Extract Title
      const titleMatch = html.match(/<h1[^>]*>([^<]+)<\/h1>/i);
      const title = titleMatch ? titleMatch[1].trim() : "Untitled";

      // Extract Description / Synopsis
      const descMatch = html.match(/<p\s+class="[^"]*text--secondary[^"]*"[^>]*>([\s\S]*?)<\/p>/i);
      const synopsis = descMatch ? descMatch[1].replace(/<[^>]+>/g, "").trim() : "";

      // Extract Cover
      const coverMatch = html.match(/<div\s+class="[^"]*flex-shrink-0[^"]*"[^>]*>[\s\S]*?<img\s+[^>]*data-src="([^"]+)"/i);
      const cover = coverMatch ? coverMatch[1].trim() : "";

      // Extract Chapters
      const chRegex = /<a\s+[^>]*href="\/chapters\/([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
      const chapters = [];
      const scanlatorsSet = new Set();
      let chMatch;

      while ((chMatch = chRegex.exec(html)) !== null) {
        const rawChId = chMatch[1].trim();
        const chId = rawChId.replace(/\//g, "~");
        const chTitle = chMatch[2].replace(/<[^>]+>/g, "").trim();
        const num = this._parseChapterNum(chTitle);
        const scanlator = this._parseScanlator(chTitle);
        scanlatorsSet.add(scanlator);

        this._chapterMangaMap.set(chId, mangaId);
        this._chapterMangaMap.set(rawChId, mangaId);

        chapters.push({
          id: chId,
          number: num,
          title: chTitle,
          uploadedAt: null,
          scanlatorId: scanlator,
          scanlatorName: scanlator,
          group: scanlator,
          groups: [scanlator]
        });
      }

      // Sort ascending by chapter number
      chapters.sort((a, b) => a.number - b.number);

      const scanlators = Array.from(scanlatorsSet).map(s => ({ id: s, name: s }));

      const result = {
        id: mangaId,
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
        scanlators,
        provider: "mangapill"
      };

      this._detailsCache.set(id, { data: result, timestamp: Date.now() });
      if (mangaId !== id) {
        this._detailsCache.set(mangaId, { data: result, timestamp: Date.now() });
      }

      return result;
    } catch (err) {
      console.warn(`[MangaPillReaderProvider] details failed for '${id}':`, err.message);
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
      provider: "mangapill"
    };
  }

  /**
   * Fetch pages for a chapter
   */
  async chapterPages(chapterId, mangaId) {
    try {
      const upstreamChapterId = (chapterId || "").replace(/~/g, "/");
      const res = await this._client.get(`/chapters/${upstreamChapterId}`);
      const html = res.data;
      if (typeof html !== "string") throw new Error("Invalid chapter HTML response from MangaPill");

      const pageRegex = /<picture[^>]*>[\s\S]*?<img\s+[^>]*data-src="([^"]+)"/gi;
      const pages = [];
      let pageMatch;
      let count = 0;

      while ((pageMatch = pageRegex.exec(html)) !== null) {
        count++;
        pages.push({
          number: count,
          url: pageMatch[1].trim(),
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
        provider: "mangapill"
      };
    } catch (err) {
      console.warn(`[MangaPillReaderProvider] chapterPages failed for '${chapterId}':`, err.message);
      return {
        chapterId,
        mangaId: mangaId || null,
        pages: [],
        total: 0,
        provider: "mangapill",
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
