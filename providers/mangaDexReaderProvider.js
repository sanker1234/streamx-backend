// streamx-backend/providers/mangaDexReaderProvider.js
//
// High-performance ReaderProvider implementation using MangaDex official REST API (api.mangadex.org).
// Completely open, free, non-Cloudflare blocked on datacenters/Render, and provides
// verified English chapters, scanlation groups, and high-definition image panels.

import { ReaderProvider } from "./base/ReaderProvider.js";
import axios from "axios";

const MANGADEX_API = "https://api.mangadex.org";
const MANGADEX_UPLOADS = "https://uploads.mangadex.org";

export class MangaDexReaderProvider extends ReaderProvider {
  constructor() {
    super("mangadex");
    this._chapterMangaMap = new Map();
    this._detailsCache = new Map();
    this._client = axios.create({
      baseURL: MANGADEX_API,
      timeout: 15000,
      headers: {
        "User-Agent": "CineJoy/1.0 (https://cinejoy.pages.dev)",
        "Accept": "application/json"
      }
    });
  }

  /**
   * Helper to parse chapter numbers reliably
   */
  _parseChapterNum(chStr) {
    if (typeof chStr === "number" && !isNaN(chStr)) return chStr;
    if (typeof chStr === "string") {
      const match = chStr.match(/(\d+(\.\d+)?)/);
      if (match) return parseFloat(match[1]);
    }
    return 0;
  }

  /**
   * Helper to format cover image URL from MangaDex relationships
   */
  _extractCoverUrl(manga) {
    if (!manga) return null;
    const coverRel = manga.relationships?.find(r => r.type === "cover_art");
    const fileName = coverRel?.attributes?.fileName;
    if (fileName && manga.id) {
      return `${MANGADEX_UPLOADS}/covers/${manga.id}/${fileName}.512.jpg`;
    }
    return null;
  }

  /**
   * Search MangaDex for manga/manhwa/webtoons
   * @param {string} query
   * @param {number} [page=1]
   * @param {number} [limit=24]
   */
  async search(query = "", page = 1, limit = 24) {
    try {
      const offset = (Math.max(1, page) - 1) * limit;
      const params = {
        limit,
        offset,
        "includes[]": ["cover_art", "author"],
        "contentRating[]": ["safe", "suggestive"],
        "order[relevance]": "desc",
        hasAvailableChapters: "true"
      };

      if (query && query.trim()) {
        params.title = query.trim();
      }

      const res = await this._client.get("/manga", { params });
      if (res.data?.result !== "ok") {
        return { results: [], page, total: 0, provider: "mangadex" };
      }

      const rawList = res.data.data || [];
      const results = rawList.map(m => {
        const titleEn = m.attributes?.title?.en || Object.values(m.attributes?.title || {})[0] || "Untitled";
        const altTitles = (m.attributes?.altTitles || []).map(t => Object.values(t)[0]).filter(Boolean);
        const cover = this._extractCoverUrl(m);
        const status = (m.attributes?.status || "ongoing");
        const authorRel = m.relationships?.find(r => r.type === "author");
        const author = authorRel?.attributes?.name;

        return {
          id: m.id,
          title: titleEn,
          englishTitle: titleEn,
          altTitles,
          cover,
          poster: cover,
          type: "manga",
          medium: "Comic",
          status: status.charAt(0).toUpperCase() + status.slice(1),
          lastChapter: m.attributes?.lastChapter ? this._parseChapterNum(m.attributes.lastChapter) : null,
          year: m.attributes?.year || null,
          authors: author ? [author] : [],
          provider: "mangadex"
        };
      });

      return {
        results,
        page,
        total: res.data.total || results.length,
        provider: "mangadex"
      };
    } catch (err) {
      console.warn(`[MangaDexReaderProvider] Search failed for '${query}':`, err.message);
      return { results: [], page, total: 0, provider: "mangadex" };
    }
  }

  /**
   * Fetch full manga details and chapters
   * @param {string} id - MangaDex UUID or search query
   */
  async details(id) {
    const cached = this._detailsCache.get(id);
    if (cached && (Date.now() - cached.timestamp < 15 * 60 * 1000)) {
      return cached.data;
    }

    try {
      let mangaId = id;
      let mangaObj = null;

      // If id is not a standard UUID, search by title first
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
      if (!isUuid) {
        const searchRes = await this.search(id, 1, 5);
        if (searchRes.results.length === 0) {
          throw new Error(`Manga '${id}' not found on MangaDex`);
        }
        mangaId = searchRes.results[0].id;
      }

      // Fetch manga details
      const detailRes = await this._client.get(`/manga/${mangaId}`, {
        params: {
          "includes[]": ["cover_art", "author", "artist"]
        }
      });

      if (detailRes.data?.result !== "ok" || !detailRes.data.data) {
        throw new Error(`Failed to load details for MangaDex ID ${mangaId}`);
      }

      mangaObj = detailRes.data.data;
      const title = mangaObj.attributes?.title?.en || Object.values(mangaObj.attributes?.title || {})[0] || "Untitled";
      const englishTitle = mangaObj.attributes?.title?.en || title;
      const synopsis = mangaObj.attributes?.description?.en || Object.values(mangaObj.attributes?.description || {})[0] || "";
      const cover = this._extractCoverUrl(mangaObj);
      const statusRaw = mangaObj.attributes?.status || "ongoing";
      const status = statusRaw.charAt(0).toUpperCase() + statusRaw.slice(1);
      const genres = (mangaObj.attributes?.tags || [])
        .filter(t => t.attributes?.group === "genre")
        .map(t => t.attributes?.name?.en || Object.values(t.attributes?.name || {})[0])
        .filter(Boolean);

      // Fetch all English chapters with scanlation groups
      const chapters = await this._fetchAllChapters(mangaId);

      // Extract unique scanlators
      const scanlatorsMap = new Map();
      chapters.forEach(ch => {
        if (ch.scanlatorName) {
          scanlatorsMap.set(ch.scanlatorName, {
            id: ch.scanlatorId || ch.scanlatorName,
            name: ch.scanlatorName
          });
        }
      });
      const scanlators = Array.from(scanlatorsMap.values());

      const result = {
        id: mangaId,
        title,
        englishTitle,
        synopsis,
        cover,
        poster: cover,
        status,
        type: "manga",
        medium: "Comic",
        genres,
        totalChapters: chapters.length,
        chapters,
        scanlators,
        provider: "mangadex"
      };

      this._detailsCache.set(id, { data: result, timestamp: Date.now() });
      if (mangaId !== id) {
        this._detailsCache.set(mangaId, { data: result, timestamp: Date.now() });
      }

      return result;
    } catch (err) {
      console.warn(`[MangaDexReaderProvider] details failed for '${id}':`, err.message);
      throw err;
    }
  }

  /**
   * Internal recursive chapter feed fetcher
   */
  async _fetchAllChapters(mangaId, offset = 0, limit = 500) {
    try {
      const res = await this._client.get(`/manga/${mangaId}/feed`, {
        params: {
          "translatedLanguage[]": ["en"],
          "order[chapter]": "asc",
          limit,
          offset,
          "includes[]": ["scanlation_group"]
        }
      });

      if (res.data?.result !== "ok" || !Array.isArray(res.data.data)) {
        return [];
      }

      const rawChapters = res.data.data;
      const parsedChapters = rawChapters
        .filter(ch => ch.attributes?.chapter !== undefined && ch.attributes?.chapter !== null && (ch.attributes?.pages === undefined || ch.attributes?.pages > 0) && !ch.attributes?.externalUrl)
        .map(ch => {
          const num = this._parseChapterNum(ch.attributes.chapter);
          const groupRel = ch.relationships?.find(r => r.type === "scanlation_group");
          const groupName = groupRel?.attributes?.name || "MangaDex";
          const uploadedAt = ch.attributes?.publishAt || ch.attributes?.createdAt || null;
          const title = ch.attributes?.title ? `Ch. ${ch.attributes.chapter} - ${ch.attributes.title}` : `Chapter ${ch.attributes.chapter}`;

          // Register chapterId -> mangaId map
          this._chapterMangaMap.set(ch.id, mangaId);

          return {
            id: ch.id,
            number: num,
            title,
            uploadedAt,
            scanlatorId: groupRel?.id || groupName,
            scanlatorName: groupName,
            group: groupName,
            groups: [groupName]
          };
        });

      const total = res.data.total || 0;
      if (offset + limit < total && offset + limit < 2500) {
        const nextBatch = await this._fetchAllChapters(mangaId, offset + limit, limit);
        return [...parsedChapters, ...nextBatch];
      }

      return parsedChapters;
    } catch (err) {
      console.warn(`[MangaDexReaderProvider] _fetchAllChapters failed for ${mangaId}:`, err.message);
      return [];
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
      provider: "mangadex"
    };
  }

  /**
   * Fetch high-definition page image URLs for a chapter
   * @param {string} chapterId
   * @param {string} [mangaId]
   */
  async chapterPages(chapterId, mangaId) {
    try {
      const res = await this._client.get(`/at-home/server/${chapterId}`);
      if (res.data?.result !== "ok") {
        throw new Error(`Failed to load chapter pages from MangaDex At-Home`);
      }

      const { baseUrl, chapter } = res.data;
      if (!chapter || !Array.isArray(chapter.data)) {
        return { chapterId, mangaId: mangaId || null, pages: [], provider: "mangadex" };
      }

      const hash = chapter.hash;
      const pages = chapter.data.map((fileName, idx) => ({
        number: idx + 1,
        url: `${baseUrl}/data/${hash}/${fileName}`,
        width: 0,
        height: 0,
        scrambled: false
      }));

      const resolvedMangaId = mangaId || this._chapterMangaMap.get(chapterId) || null;

      return {
        chapterId,
        mangaId: resolvedMangaId,
        pages,
        total: pages.length,
        provider: "mangadex"
      };
    } catch (err) {
      console.warn(`[MangaDexReaderProvider] chapterPages failed for '${chapterId}':`, err.message);
      return {
        chapterId,
        mangaId: mangaId || null,
        pages: [],
        total: 0,
        provider: "mangadex",
        error: err.message
      };
    }
  }

  /**
   * Check provider health
   */
  async healthCheck() {
    const t0 = Date.now();
    try {
      const res = await this._client.get("/ping");
      return {
        ok: res.data?.result === "pong" || res.status === 200,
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
