// streamx-backend/providers/vylaReaderProvider.js
//
// High-performance ReaderProvider implementation using Vyla SDK (@vyla-entertainment/sdk).
// Provides direct manga search, trending, details, chapter lists, and high-res page image URLs.

import { ReaderProvider } from "./base/ReaderProvider.js";
import VylaSDK from "@vyla-entertainment/sdk";
import { Session, ClientIdentifier, initTLS } from "node-tls-client";

let _tlsInitialized = false;
let _sessionInstance = null;

async function getAtsuSession() {
  if (!_tlsInitialized) {
    try {
      await initTLS();
    } catch (e) {
      // Ignore if already initialized
    }
    _tlsInitialized = true;
  }
  if (!_sessionInstance) {
    _sessionInstance = new Session({
      clientIdentifier: ClientIdentifier.chrome_131,
      timeout: 15000,
    });
  }
  return _sessionInstance;
}

export class VylaReaderProvider extends ReaderProvider {
  constructor(options = {}) {
    super("vyla");
    this.sdk = new VylaSDK({
      tmdbApiKey: process.env.TMDB_API_KEY || "dummy",
      ...options,
    });

    // In-memory chapterId -> mangaId cache for automatic resolution
    this._chapterMangaMap = new Map();
    // Cache details to avoid re-fetching 20+ pages on every click (15-min TTL)
    this._detailsCache = new Map();
  }

  /**
   * Search manga or fetch trending titles when query is empty.
   * Supports options.medium ("Novel" or "Comic") and options.format ("novel").
   * @param {string} query
   * @param {number} [page=1]
   * @param {object} [options={}]
   * @returns {Promise<{ results: Array<object>, page: number, total: number, provider: string }>}
   */
  async search(query = "", page = 1, options = {}) {
    try {
      const perPage = 24;

      // 1. Direct high-performance Typesense search for illustrated Comics/Manga/Manhwa/Manhua
      // Excludes unillustrated text novels (medium:!=Novel) per user requirement
      try {
        const session = await getAtsuSession();
        const cleanQ = query && query.trim() ? query.trim() : "*";
        const params = new URLSearchParams({
          q: cleanQ,
          query_by: "title,englishTitle,otherNames,authors,acronyms",
          query_by_weights: "4,3,2,2,1",
          num_typos: "4,3,2,1,0",
          prefix: "true,true,true,true,false",
          include_fields: "id,title,englishTitle,authors,poster,posterSmall,posterMedium,type,medium,isAdult,status,year,mbRating,popularity,dateAdded",
          filter_by: "isAdult:=false && views:>0 && hidden:!=true && medium:!=Novel",
          sort_by: "views:desc",
          page: String(page),
          per_page: String(perPage),
          infix: "off,off,fallback,off,off"
        });

        const res = await session.get(`https://atsu.moe/collections/manga/documents/search?${params.toString()}`, {
          headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
            "Referer": "https://atsu.moe/",
            "Origin": "https://atsu.moe"
          }
        });

        if (res && res.status === 200) {
          const rawText = typeof res.text === "function" ? await res.text() : res.body;
          const data = typeof rawText === "string" ? JSON.parse(rawText) : rawText;
          const results = (data?.hits || []).map(hit => {
            const doc = hit.document || {};
            const formatAsset = (u) => {
              if (!u) return null;
              if (u.startsWith("http://") || u.startsWith("https://")) return u;
              if (u.startsWith("/static/")) return `https://cdn.atsu.moe${u}`;
              if (u.startsWith("static/")) return `https://cdn.atsu.moe/${u}`;
              return `https://cdn.atsu.moe/static/${u.startsWith('/') ? u.slice(1) : u}`;
            };
            return {
              id: doc.id,
              title: doc.title || doc.englishTitle || "Untitled",
              englishTitle: doc.englishTitle || null,
              cover: formatAsset(doc.poster) || formatAsset(doc.posterMedium) || formatAsset(doc.posterSmall) || null,
              type: (doc.type || "manga").toLowerCase(),
              medium: doc.medium || "Comic",
              status: doc.status || "Ongoing",
              lastChapter: null,
              year: doc.year || null,
              rating: doc.mbRating ? Number(Number(doc.mbRating).toFixed(1)) : null,
              popularity: doc.popularity || null,
              authors: Array.isArray(doc.authors) ? doc.authors : [],
              provider: "vyla",
            };
          }).filter(r => r.medium !== "Novel" && r.type !== "novel" && !(r.title || "").toLowerCase().includes("(novel)"));

          if (results.length > 0) {
            return {
              results,
              page: data.page || page,
              total: data.found || results.length,
              provider: "vyla"
            };
          }
        }
      } catch (tsErr) {
        console.warn("[VylaReaderProvider] Direct Typesense comic search fallback:", tsErr.message);
      }

      // 2. Standard Manga/Webtoon search via SDK with novel exclusion
      const res = await this.sdk.searchManga(query || "", page, perPage);
      let results = (res?.results || []).map(r => {
        return {
          id: r.id,
          title: r.title || r.englishTitle || "Untitled",
          englishTitle: r.englishTitle || null,
          cover: r.poster || r.posterMedium || r.posterSmall || null,
          type: (r.type || "manga").toLowerCase(),
          medium: r.medium || "Comic",
          status: r.status || "Unknown",
          lastChapter: null,
          year: r.year || null,
          rating: r.rating ? Number(Number(r.rating).toFixed(1)) : null,
          popularity: r.popularity || null,
          authors: Array.isArray(r.authors) ? r.authors : [],
          provider: "vyla",
        };
      }).filter(r => r.medium !== "Novel" && r.type !== "novel" && !(r.title || "").toLowerCase().includes("(novel)"));

      return {
        results,
        page: res?.page || page,
        total: res?.total || results.length,
        provider: "vyla",
      };
    } catch (err) {
      console.error(`[VylaReaderProvider] search failed for '${query}':`, err.message);
      throw err;
    }
  }

  /**
   * Helper to resolve clean numeric chapter number from string/title/number.
   */
  _parseChapterNum(ch) {
    if (typeof ch.number === "number" && !isNaN(ch.number)) return ch.number;
    if (typeof ch.number === "string") {
      const match = ch.number.match(/(\d+(\.\d+)?)/);
      if (match) return parseFloat(match[1]);
    }
    const titleMatch = String(ch.title || "").match(/(?:ch(?:apter)?\.?\s*|#\s*)(\d+(\.\d+)?)/i);
    return titleMatch ? parseFloat(titleMatch[1]) : 0;
  }

  /**
   * Helper to map scanlatorId or group to a human-friendly scanner name.
   */
  _resolveScannerName(scanlatorId, group) {
    if (!scanlatorId && !group) return "Primary Scan";
    const raw = String(group || scanlatorId || "").toLowerCase();
    if (raw.includes("asura") || raw === "cmo3e2t970003ktp80ip0n5hb") return "AsuraScans";
    if (raw.includes("flame")) return "FlameComics";
    if (raw.includes("reaper")) return "ReaperScans";
    if (raw.includes("void")) return "VoidScans";
    if (raw.includes("zero")) return "ZeroScans";
    if (raw.includes("mangadex")) return "MangaDex";
    if (group && typeof group === "string" && group.length < 30) return group;
    if (scanlatorId && typeof scanlatorId === "string" && scanlatorId.length <= 12) return `Scanner ${scanlatorId}`;
    return "Primary Scan";
  }

  /**
   * Fetch all chapters from Atsu using /api/manga/allChapters?mangaId=...
   * This endpoint returns the complete chapter database for all scanlation groups with exact scanlationMangaId.
   */
  async _fetchAllAtsuChapters(mangaId, initialChapters = [], scanlators = []) {
    const chapterMap = new Map();

    // Map scanlator IDs to names
    const scanlatorLookup = new Map();
    if (Array.isArray(scanlators)) {
      for (const s of scanlators) {
        if (s?.id) scanlatorLookup.set(s.id, s.name || s.id);
      }
    }

    try {
      const session = await getAtsuSession();
      // 1. Query the high-performance allChapters endpoint which contains all chapters and scanlators
      const res = await session.get(`https://atsu.moe/api/manga/allChapters?mangaId=${encodeURIComponent(mangaId)}`, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          "Referer": "https://atsu.moe/",
          "Origin": "https://atsu.moe"
        }
      });

      if (res && res.status === 200) {
        const rawText = typeof res.text === "function" ? await res.text() : res.body;
        const data = typeof rawText === "string" ? JSON.parse(rawText) : rawText;
        const allChapters = Array.isArray(data?.chapters) ? data.chapters : [];

        for (const ch of allChapters) {
          if (!ch?.id) continue;
          const num = this._parseChapterNum(ch);
          const scanlatorName = scanlatorLookup.get(ch.scanlationMangaId) || this._resolveScannerName(ch.scanlationMangaId, ch.group);
          const uploadedAt = ch.createdAt ? (typeof ch.createdAt === "number" ? new Date(ch.createdAt).toISOString() : String(ch.createdAt)) : null;

          chapterMap.set(ch.id, {
            id: ch.id,
            number: num,
            title: ch.title || `Chapter ${num}`,
            pageCount: ch.pageCount || 0,
            uploadedAt,
            scanlatorId: ch.scanlationMangaId || null,
            scanlatorName: scanlatorName,
            group: scanlatorName,
            groups: [scanlatorName],
          });
        }
      }
    } catch (err) {
      console.warn(`[VylaReaderProvider] allChapters endpoint failed for ${mangaId}: ${err.message}.`);
    }

    // 2. If allChapters was empty or failed, fallback to initialChapters
    if (chapterMap.size === 0 && Array.isArray(initialChapters)) {
      for (const ch of initialChapters) {
        if (!ch?.id) continue;
        const num = this._parseChapterNum(ch);
        const scanner = this._resolveScannerName(ch.scanlatorId, ch.group || scanlatorLookup.get(ch.scanlatorId));
        chapterMap.set(ch.id, {
          id: ch.id,
          number: num,
          title: ch.title || `Chapter ${num}`,
          pageCount: ch.pageCount || 0,
          uploadedAt: ch.createdAt || ch.uploadedAt || null,
          scanlatorId: ch.scanlatorId || null,
          scanlatorName: scanner,
          group: scanner,
          groups: [scanner],
        });
      }
    }

    const merged = Array.from(chapterMap.values());
    merged.sort((a, b) => {
      if (a.number !== b.number) return a.number - b.number;
      return String(a.title || "").localeCompare(String(b.title || ""), undefined, { numeric: true });
    });
    return merged;
  }

  /**
   * Fetch full manga details and chapters.
   * @param {string} id
   */
  async details(id) {
    const cached = this._detailsCache.get(id);
    if (cached && (Date.now() - cached.timestamp < 15 * 60 * 1000)) {
      return cached.data;
    }

    try {
      const data = await this.sdk.getManga(id);
      if (!data) throw new Error(`Manga with ID "${id}" not found`);

      // Fetch all chapters across Atsu pagination to include every single chapter
      const chapters = await this._fetchAllAtsuChapters(id, data.chapters || [], data.scanlators || []);

      // Cache chapterId -> mangaId mapping for every single chapter
      for (const ch of chapters) {
        if (ch?.id) {
          this._chapterMangaMap.set(ch.id, id);
        }
      }

      // Unique scanners
      const availableScanners = Array.from(new Set(chapters.map(c => c.scanlatorName).filter(Boolean)));

      // Fetch relations and external IDs from Atsu page
      let relations = [];
      let novelUpdatesId = null;
      let mangaUpdatesId = null;
      let rawTotalChapterCount = null;
      try {
        const session = await getAtsuSession();
        const pageRes = await session.get(`https://atsu.moe/api/manga/page?id=${id}`, {
          headers: {
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
            "Referer": "https://atsu.moe/",
            "Origin": "https://atsu.moe"
          }
        });
        if (pageRes && pageRes.status === 200) {
          const rawText = typeof pageRes.text === "function" ? await pageRes.text() : pageRes.body;
          const parsed = typeof rawText === "string" ? JSON.parse(rawText) : rawText;
          const rawPage = parsed?.mangaPage;
          if (rawPage) {
            rawTotalChapterCount = rawPage.totalChapterCount || null;
            novelUpdatesId = rawPage.novelUpdatesId || null;
            mangaUpdatesId = rawPage.mangaUpdatesId || null;
            if (Array.isArray(rawPage.relations)) {
              relations = rawPage.relations.map(rel => {
                const m = rel.manga || {};
                const poster = m.image ? (m.image.startsWith("http") ? m.image : `https://cdn.atsu.moe/static/${m.image}`) : null;
                return {
                  type: rel.type || "Related",
                  id: m.id,
                  title: m.title || "Related Title",
                  medium: m.medium || "Comic",
                  typeFormat: m.type || "Manga",
                  poster
                };
              });
            }
          }
        }
      } catch (e) {
        console.warn(`[VylaReaderProvider] Could not load extra relations for '${id}':`, e.message);
      }

      // If this entry is an unillustrated text Novel, automatically bridge to its illustrated Comic adaptation
      if (data.medium === "Novel" || (data.title || "").toLowerCase().includes("(novel)")) {
        const cleanTitle = (data.title || "").replace(/\s*\(Novel\)/i, "").trim();
        // 1. Try finding in direct relations matching cleanTitle
        let comicRel = (relations || []).find(r => 
          (r.medium === "Comic" || r.typeFormat === "Manwha" || r.typeFormat === "Manga" || r.typeFormat === "Manhua") &&
          (cleanTitle.toLowerCase().includes((r.title || "").toLowerCase()) || (r.title || "").toLowerCase().includes(cleanTitle.toLowerCase()))
        );
        // 2. If no direct title match in relations, fallback to any comic relation
        if (!comicRel) {
          comicRel = (relations || []).find(r => r.medium === "Comic" || r.typeFormat === "Manwha" || r.typeFormat === "Manga" || r.typeFormat === "Manhua");
        }
        // 3. Fallback to direct search by cleanTitle
        if (!comicRel && cleanTitle) {
          try {
            const searchRes = await this.search(cleanTitle, 1);
            const directMatch = (searchRes?.results || []).find(r => r.id !== id && r.medium !== "Novel" && r.type !== "novel");
            if (directMatch) {
              comicRel = { id: directMatch.id, title: directMatch.title, typeFormat: directMatch.type };
            }
          } catch (_) {}
        }
        if (comicRel && comicRel.id && comicRel.id !== id) {
          console.log(`[VylaReaderProvider] Bridging novel '${id}' (${data.title}) -> readable comic adaptation '${comicRel.id}' (${comicRel.title})`);
          return this.details(comicRel.id);
        }
      }

      // Derive canonical original chapter count (not inflated by multi-scan uploads)
      const rawCount = data.totalChapters || rawTotalChapterCount;
      const uniqueNumbers = new Set(
        chapters
          .map(c => (typeof c.number === "number" && !isNaN(c.number)) ? c.number : this._parseChapterNum(c))
          .filter(n => typeof n === "number" && !isNaN(n) && n > 0)
      );
      const maxChapterNum = uniqueNumbers.size > 0 ? Math.floor(Math.max(...uniqueNumbers)) : 0;
      let originalChapterCount = 0;
      if (rawCount && !isNaN(Number(rawCount)) && Number(rawCount) > 0) {
        originalChapterCount = Math.floor(Number(rawCount));
      } else {
        originalChapterCount = maxChapterNum || uniqueNumbers.size || chapters.length || 0;
      }

      const result = {
        id: data.id,
        title: data.title || data.englishTitle || "Untitled",
        englishTitle: data.englishTitle || null,
        cover: data.poster || null,
        description: data.synopsis || "No synopsis available.",
        synopsis: data.synopsis || "No synopsis available.",
        status: data.status || "Unknown",
        type: (data.type || "manga").toLowerCase(),
        medium: data.medium || "Comic",
        rating: data.rating ? Number(Number(data.rating).toFixed(1)) : null,
        views: data.views || null,
        authors: Array.isArray(data.authors) ? data.authors : [],
        genres: Array.isArray(data.genres) ? data.genres : [],
        tags: Array.isArray(data.tags) ? data.tags : [],
        totalChapters: originalChapterCount,
        totalRawChapters: chapters.length,
        availableScanners,
        chapters,
        relations,
        novelUpdatesId,
        mangaUpdatesId,
        provider: "vyla",
      };

      this._detailsCache.set(id, { timestamp: Date.now(), data: result });
      return result;
    } catch (err) {
      console.error(`[VylaReaderProvider] details failed for '${id}':`, err.message);
      throw err;
    }
  }

  /**
   * Fetch chapter list with sorting and pagination options.
   * @param {string} id
   * @param {object} [options]
   */
  async chapters(id, options = {}) {
    try {
      const details = await this.details(id);
      let list = details.chapters || [];

      // Filter by scanlation group/scanner if provided
      if (options.group && options.group !== "all") {
        const targetGroup = options.group.toLowerCase();
        const filtered = list.filter(c => (c.scanlatorName && c.scanlatorName.toLowerCase() === targetGroup) || (c.scanlatorId && c.scanlatorId.toLowerCase() === targetGroup));
        if (filtered.length > 0) list = filtered;
      }

      // Sort: 'asc' (Ch 1 -> End) or 'desc' (Latest -> Ch 1)
      const sort = options.sort === "desc" ? "desc" : "asc";
      list = [...list].sort((a, b) => {
        return sort === "desc" ? b.number - a.number : a.number - b.number;
      });

      const page = parseInt(options.page) || 1;
      const limit = parseInt(options.limit) || 1000;
      const start = (page - 1) * limit;
      const paginated = limit >= 1000 ? list : list.slice(start, start + limit);
      const totalPages = Math.ceil(list.length / limit) || 1;

      const isFilteredGroup = options.group && options.group !== "all";
      const totalChapters = isFilteredGroup ? list.length : (details.totalChapters || list.length);

      return {
        id,
        chapters: paginated,
        totalChapters,
        totalRawChapters: list.length,
        availableScanners: details.availableScanners || [],
        page,
        totalPages,
        provider: "vyla",
      };
    } catch (err) {
      console.error(`[VylaReaderProvider] chapters failed for '${id}':`, err.message);
      throw err;
    }
  }

  /**
   * Fetch chapter page images.
   * Accepts chapterId, and optional mangaId or "mangaId:chapterId" syntax.
   * @param {string} chapterId
   * @param {string} [mangaId=null]
   */
  async chapterPages(chapterId, mangaId = null) {
    try {
      let resolvedMangaId = mangaId;
      let actualChapterId = chapterId;

      if (chapterId && chapterId.includes(":")) {
        const parts = chapterId.split(":");
        resolvedMangaId = parts[0];
        actualChapterId = parts[1];
      } else if (!resolvedMangaId) {
        resolvedMangaId = this._chapterMangaMap.get(chapterId);
      }

      if (!resolvedMangaId) {
        throw new Error(
          `Cannot resolve mangaId for chapter "${chapterId}". Please supply mangaId via query or call details first.`
        );
      }

      let res = null;
      try {
        res = await this.sdk.getMangaChapter(resolvedMangaId, actualChapterId);
      } catch (sdkErr) {
        console.warn(`[VylaReaderProvider] getMangaChapter('${resolvedMangaId}', '${actualChapterId}') raw error: ${sdkErr.message}`);
        // For novels or text chapters where Atsu returns 0 or 404, gracefully return empty pages
        return {
          chapterId: actualChapterId,
          mangaId: resolvedMangaId,
          chapterNumber: 1,
          title: `Chapter`,
          pages: [],
          total: 0,
          isNovel: true,
          provider: "vyla",
          message: sdkErr.message
        };
      }

      const pages = (res?.pages || []).map(p => ({
        number: p.number,
        url: p.url,
        width: p.width,
        height: p.height,
        aspectRatio: p.aspectRatio,
        scrambled: false,
      }));

      return {
        chapterId: actualChapterId,
        mangaId: resolvedMangaId,
        chapterNumber: res?.number || 1,
        title: res?.title || `Chapter ${res?.number || 1}`,
        pages,
        total: pages.length,
        provider: "vyla",
      };
    } catch (err) {
      console.error(`[VylaReaderProvider] chapterPages failed for '${chapterId}':`, err.message);
      return {
        chapterId,
        mangaId,
        pages: [],
        total: 0,
        provider: "vyla",
        error: err.message
      };
    }
  }

  /**
   * Fast health probe.
   */
  async healthCheck() {
    const t0 = Date.now();
    try {
      const res = await this.sdk.searchManga("Naruto", 1, 1);
      const ok = Boolean(res && res.results && res.results.length > 0);
      return { ok, latencyMs: Date.now() - t0 };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - t0, error: err.message };
    }
  }

  supportsScanGroups() {
    return false;
  }
}

