// streamx-backend/controllers/mangaController.js
//
// Handles all /api/manga/* routes.
// Does NOT touch animeController.js or any existing functionality.
//
// Endpoints:
//   GET /api/manga/trending
//   GET /api/manga/popular
//   GET /api/manga/search?q=&page=
//   GET /api/manga/details/:id
//   GET /api/manga/manhwa            (trending manhwa via country=KR)
//   GET /api/manga/manhua            (trending manhua via country=CN)
//   GET /api/manga/chapters/:id?provider=&page=&group=&sort=
//   GET /api/manga/pages/:chapterId?provider=
//   GET /api/manga/providers/health

import * as anilistProvider from "../providers/anilistProvider.js";
import { readerRegistry } from "../providers/readerProviderRegistry.js";

// ── In-memory caches (same pattern as animeController.js) ────────────────────
const detailsCache  = new Map();   // TTL: 30 min
const listCache     = new Map();   // TTL: 15 min
const searchCache   = new Map();   // TTL: 10 min
const chaptersCache = new Map();   // TTL: 10 min
const pagesCache    = new Map();   // TTL: 60 min (pages rarely change)

const CACHE_TTL = {
  details:  30 * 60 * 1000,
  list:     15 * 60 * 1000,
  search:   10 * 60 * 1000,
  chapters: 10 * 60 * 1000,
  pages:    60 * 60 * 1000,
};

function fromCache(map, key, ttl) {
  const entry = map.get(key);
  if (entry && Date.now() - entry.ts < ttl) return entry.data;
  return null;
}

function toCache(map, key, data) {
  map.set(key, { data, ts: Date.now() });
}

// ── Manga Metadata (AniList) ──────────────────────────────────────────────────

/**
 * GET /api/manga/trending
 */
export async function getTrending(req, res) {
  const page = parseInt(req.query.page) || 1;
  try {
    const cacheKey = `trending-${page}`;
    const cached = fromCache(listCache, cacheKey, CACHE_TTL.list);
    if (cached) return res.json(cached);

    if (readerRegistry.hasProviders()) {
      try {
        const vylaProvider = readerRegistry.getProvider("vyla");
        const vylaData = await vylaProvider.search("", page);
        if (vylaData && vylaData.results && vylaData.results.length > 0) {
          const resp = {
            success: true,
            results: vylaData.results,
            page: vylaData.page || page,
            total_pages: Math.ceil((vylaData.total || 100) / 24),
            provider: "vyla"
          };
          toCache(listCache, cacheKey, resp);
          return res.json(resp);
        }
      } catch (e) {
        console.warn("[Manga Controller] Vyla trending fetch failed, falling back to AniList:", e.message);
      }
    }

    const data = await anilistProvider.fetchMangaList({
      page,
      sort: ["TRENDING_DESC", "POPULARITY_DESC"],
    });
    toCache(listCache, cacheKey, data);
    res.json(data);
  } catch (err) {
    console.error("[Manga Controller] getTrending failed:", err.message);
    res.json({ success: true, results: [], total_pages: 1, page: page, error: err.message });
  }
}

/**
 * GET /api/manga/popular
 */
export async function getPopular(req, res) {
  const page = parseInt(req.query.page) || 1;
  try {
    const cacheKey = `popular-${page}`;
    const cached = fromCache(listCache, cacheKey, CACHE_TTL.list);
    if (cached) return res.json(cached);

    if (readerRegistry.hasProviders()) {
      try {
        const vylaProvider = readerRegistry.getProvider("vyla");
        const vylaData = await vylaProvider.search("", page);
        if (vylaData && vylaData.results && vylaData.results.length > 0) {
          const resp = {
            success: true,
            results: vylaData.results,
            page: vylaData.page || page,
            total_pages: Math.ceil((vylaData.total || 100) / 24),
            provider: "vyla"
          };
          toCache(listCache, cacheKey, resp);
          return res.json(resp);
        }
      } catch (e) {
        console.warn("[Manga Controller] Vyla popular fetch failed, falling back to AniList:", e.message);
      }
    }

    const data = await anilistProvider.fetchMangaList({
      page,
      sort: ["POPULARITY_DESC"],
    });
    toCache(listCache, cacheKey, data);
    res.json(data);
  } catch (err) {
    console.error("[Manga Controller] getPopular failed:", err.message);
    res.json({ success: true, results: [], total_pages: 1, page: page, error: err.message });
  }
}

/**
 * GET /api/manga/manhwa — trending manhwa (Korean origin)
 */
export async function getManhwa(req, res) {
  const page = parseInt(req.query.page) || 1;
  try {
    const cacheKey = `manhwa-${page}`;
    const cached = fromCache(listCache, cacheKey, CACHE_TTL.list);
    if (cached) return res.json(cached);

    if (readerRegistry.hasProviders()) {
      try {
        const vylaProvider = readerRegistry.getProvider("vyla");
        const vylaData = await vylaProvider.search("manhwa", page);
        if (vylaData && vylaData.results && vylaData.results.length > 0) {
          const resp = {
            success: true,
            results: vylaData.results,
            page: vylaData.page || page,
            total_pages: Math.ceil((vylaData.total || 100) / 24),
            provider: "vyla"
          };
          toCache(listCache, cacheKey, resp);
          return res.json(resp);
        }
      } catch (e) {
        console.warn("[Manga Controller] Vyla manhwa fetch failed:", e.message);
      }
    }

    const data = await anilistProvider.fetchMangaList({
      page,
      sort: ["POPULARITY_DESC"],
      countryOfOrigin: "KR",
    });
    toCache(listCache, cacheKey, data);
    res.json(data);
  } catch (err) {
    console.error("[Manga Controller] getManhwa failed:", err.message);
    res.json({ success: true, results: [], total_pages: 1, page: page, error: err.message });
  }
}

/**
 * GET /api/manga/manhua — trending manhua (Chinese origin)
 */
export async function getManhua(req, res) {
  const page = parseInt(req.query.page) || 1;
  try {
    const cacheKey = `manhua-${page}`;
    const cached = fromCache(listCache, cacheKey, CACHE_TTL.list);
    if (cached) return res.json(cached);

    if (readerRegistry.hasProviders()) {
      try {
        const vylaProvider = readerRegistry.getProvider("vyla");
        const vylaData = await vylaProvider.search("manhua", page);
        if (vylaData && vylaData.results && vylaData.results.length > 0) {
          const resp = {
            success: true,
            results: vylaData.results,
            page: vylaData.page || page,
            total_pages: Math.ceil((vylaData.total || 100) / 24),
            provider: "vyla"
          };
          toCache(listCache, cacheKey, resp);
          return res.json(resp);
        }
      } catch (e) {
        console.warn("[Manga Controller] Vyla manhua fetch failed:", e.message);
      }
    }

    const data = await anilistProvider.fetchMangaList({
      page,
      sort: ["POPULARITY_DESC"],
      countryOfOrigin: "CN",
    });
    toCache(listCache, cacheKey, data);
    res.json(data);
  } catch (err) {
    console.error("[Manga Controller] getManhua failed:", err.message);
    res.json({ success: true, results: [], total_pages: 1, page: page, error: err.message });
  }
}

/**
 * GET /api/manga/novels — trending / popular light novels
 */
export async function getNovels(req, res) {
  // Non-readable text novels are purged per user requirement
  return res.json({ success: true, results: [], total_pages: 1, page: parseInt(req.query.page) || 1 });
}

/**
 * GET /api/manga/latest — Newly added / updated chapter releases
 */
export async function getLatest(req, res) {
  const page = parseInt(req.query.page) || 1;
  try {
    const cacheKey = `latest-${page}`;
    const cached = fromCache(listCache, cacheKey, CACHE_TTL.list);
    if (cached) return res.json(cached);

    if (readerRegistry.hasProviders()) {
      try {
        const vylaProvider = readerRegistry.getProvider("vyla");
        const vylaData = await vylaProvider.search("", page + 1);
        if (vylaData && vylaData.results && vylaData.results.length > 0) {
          const resp = {
            success: true,
            results: vylaData.results,
            page: vylaData.page || page,
            total_pages: Math.ceil((vylaData.total || 100) / 24),
            provider: "vyla"
          };
          toCache(listCache, cacheKey, resp);
          return res.json(resp);
        }
      } catch (e) {
        console.warn("[Manga Controller] Vyla latest fetch failed, falling back to AniList:", e.message);
      }
    }

    const data = await anilistProvider.fetchMangaList({
      page,
      sort: ["UPDATED_AT_DESC"],
    });
    toCache(listCache, cacheKey, data);
    res.json(data);
  } catch (err) {
    console.error("[Manga Controller] getLatest failed:", err.message);
    res.json({ success: true, results: [], total_pages: 1, page: page, error: err.message });
  }
}

/**
 * GET /api/manga/top-rated — Highest rated manga & webtoons
 */
export async function getTopRated(req, res) {
  const page = parseInt(req.query.page) || 1;
  try {
    const cacheKey = `top-rated-${page}`;
    const cached = fromCache(listCache, cacheKey, CACHE_TTL.list);
    if (cached) return res.json(cached);

    if (readerRegistry.hasProviders()) {
      try {
        const vylaProvider = readerRegistry.getProvider("vyla");
        const vylaData = await vylaProvider.search("", page + 2);
        if (vylaData && vylaData.results && vylaData.results.length > 0) {
          const resp = {
            success: true,
            results: vylaData.results,
            page: vylaData.page || page,
            total_pages: Math.ceil((vylaData.total || 100) / 24),
            provider: "vyla"
          };
          toCache(listCache, cacheKey, resp);
          return res.json(resp);
        }
      } catch (e) {
        console.warn("[Manga Controller] Vyla top-rated fetch failed, falling back to AniList:", e.message);
      }
    }

    const data = await anilistProvider.fetchMangaList({
      page,
      sort: ["SCORE_DESC"],
    });
    toCache(listCache, cacheKey, data);
    res.json(data);
  } catch (err) {
    console.error("[Manga Controller] getTopRated failed:", err.message);
    res.json({ success: true, results: [], total_pages: 1, page: page, error: err.message });
  }
}

/**
 * GET /api/manga/search?q=&page=&genre=&format=&country=&sort=&status=
 */
export async function getSearch(req, res) {
  try {
    const query = (req.query.q || "").trim();
    const page  = parseInt(req.query.page) || 1;
    const genre = (req.query.genre || "").trim();
    const format = (req.query.format || "").trim();
    const medium = (req.query.medium || "").trim();
    const country = (req.query.country || "").trim();
    const sortParam = (req.query.sort || "").trim();
    const status = (req.query.status || "").trim();
    const isNovelSearch = format.toLowerCase() === "novel" || medium.toLowerCase() === "novel";

    const cacheKey = `search-${query}-${page}-${genre}-${format}-${medium}-${country}-${sortParam}-${status}`;
    const cached = fromCache(searchCache, cacheKey, CACHE_TTL.search);
    if (cached) return res.json(cached);

    // Primary: Search Vyla/Atsu directly so results have real chapters and reading panels
    if (readerRegistry.hasProviders()) {
      try {
        const vylaProvider = readerRegistry.getProvider("vyla");
        let queryStr = query;
        if (!queryStr) {
          if (isNovelSearch) queryStr = "";
          else if (country === "KR" || format === "manhwa") queryStr = "manhwa";
          else if (country === "CN" || format === "manhua") queryStr = "manhua";
          else if (genre && genre.toLowerCase() !== "all") queryStr = genre;
          else queryStr = "";
        }
        const searchOpts = isNovelSearch ? { medium: "Novel", format: "novel" } : {};
        const vylaData = await vylaProvider.search(queryStr, page, searchOpts);
        if (vylaData && vylaData.results && vylaData.results.length > 0) {
          let results = vylaData.results;
          if (genre && genre.toLowerCase() !== "all") {
            const gLower = genre.toLowerCase();
            const matched = results.filter(r => (r.genres || []).some(g => (typeof g === "string" ? g : g.name || "").toLowerCase().includes(gLower)));
            if (matched.length > 0) results = matched;
          }
          if (status && status.toLowerCase() !== "all") {
            const sLower = status.toLowerCase();
            const isOngoing = sLower.includes("ongoing") || sLower.includes("releasing");
            const isCompleted = sLower.includes("completed") || sLower.includes("finished");
            const isHiatus = sLower.includes("hiatus");
            const matched = results.filter(r => {
              const rs = (r.status || "").toLowerCase();
              if (isOngoing) return rs.includes("ongoing") || rs.includes("releasing");
              if (isCompleted) return rs.includes("completed") || rs.includes("finished");
              if (isHiatus) return rs.includes("hiatus");
              return rs.includes(sLower);
            });
            if (matched.length > 0) results = matched;
          }
          if (isNovelSearch) {
            const matched = results.filter(r => r.medium === "Novel" || r.type === "novel");
            if (matched.length > 0) results = matched;
          } else if (country || (format && format.toLowerCase() !== "all")) {
            const isKR = country === "KR" || (format && format.toLowerCase() === "manhwa");
            const isCN = country === "CN" || (format && format.toLowerCase() === "manhua");
            const isJP = country === "JP" || (format && format.toUpperCase() === "MANGA");
            const matched = results.filter(r => {
              const rType = (r.type || "").toUpperCase();
              const rCountry = r.countryOfOrigin || "";
              if (isKR) return rCountry === "KR" || rType.includes("MANHWA") || (r.title || "").toLowerCase().includes("manhwa");
              if (isCN) return rCountry === "CN" || rType.includes("MANHUA") || (r.title || "").toLowerCase().includes("manhua");
              if (isJP) return rCountry === "JP" || rType.includes("MANGA");
              return true;
            });
            if (matched.length > 0) results = matched;
          }
          results = results.filter(r => r.medium !== "Novel" && r.type !== "novel" && !(r.title || "").toLowerCase().includes("(novel)"));
          const resp = {
            success: true,
            results: results.map(r => ({
              ...r,
              cover: r.cover || r.poster || r.poster_path || "",
              poster: r.poster || r.cover || r.poster_path || "",
              poster_path: r.poster_path || r.cover || r.poster || ""
            })),
            page: vylaData.page || page,
            total_pages: Math.ceil((vylaData.total || vylaData.results.length) / 24),
            provider: "vyla"
          };
          toCache(searchCache, cacheKey, resp);
          return res.json(resp);
        }
      } catch (e) {
        console.warn("[Manga Controller] Vyla search failed, falling back to AniList:", e.message);
      }
    }

    // Map sort parameter to AniList MediaSort
    let sort = ["POPULARITY_DESC"];
    if (sortParam === "rating" || sortParam === "score") {
      sort = ["SCORE_DESC"];
    } else if (sortParam === "trending") {
      sort = ["TRENDING_DESC", "POPULARITY_DESC"];
    } else if (sortParam === "latest" || sortParam === "updated") {
      sort = ["UPDATED_AT_DESC"];
    } else if (sortParam === "title") {
      sort = ["TITLE_ENGLISH", "TITLE_ROMAJI"];
    }

    let anilistStatus = undefined;
    if (status && status.toLowerCase() !== "all") {
      const s = status.toLowerCase();
      if (s.includes("ongoing") || s.includes("releasing")) anilistStatus = "RELEASING";
      else if (s.includes("completed") || s.includes("finished")) anilistStatus = "FINISHED";
      else if (s.includes("hiatus")) anilistStatus = "HIATUS";
    }

    let anilistCountry = country || undefined;
    let anilistFormat = undefined;
    if (format && format.toLowerCase() === "manhwa") {
      anilistCountry = "KR";
    } else if (format && format.toLowerCase() === "manhua") {
      anilistCountry = "CN";
    } else if (format && format.toUpperCase() === "MANGA") {
      anilistFormat = "MANGA";
      anilistCountry = "JP";
    }

    const data = await anilistProvider.fetchMangaList({
      page,
      search: query || undefined,
      sort,
      status: anilistStatus,
      countryOfOrigin: anilistCountry,
      format: anilistFormat,
      genre: (genre && genre.toLowerCase() !== "all") ? genre : undefined,
    });

    toCache(searchCache, cacheKey, data);
    res.json(data);
  } catch (err) {
    console.error("[Manga Controller] getSearch failed:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * GET /api/manga/details/:id
 * Returns full manga metadata (title, cover, synopsis, genres, authors, chapters, scanlators).
 * Employs a resilient multi-provider cascade (Vyla / Atsu -> MangaDex -> AniList title bridge).
 */
export async function getDetails(req, res) {
  try {
    const rawParam = req.params?.id || req.params?.mangaPath || (req.params && req.params[0]) || "";
    const id = Array.isArray(rawParam) ? rawParam.join("/") : String(rawParam || "").trim();
    if (!id) return res.status(400).json({ success: false, error: "ID is required" });

    const requestedTitle = String(req.query?.title || req.query?.q || "").trim();
    const requestedCover = String(req.query?.cover || "").trim();

    const cacheKey = `details-${id}-${requestedTitle}`;
    const cached = fromCache(detailsCache, cacheKey, CACHE_TTL.details);
    if (cached && cached.chapters && cached.chapters.length > 0) return res.json(cached);

    let mangaData = null;

    const vylaProvider = readerRegistry.hasProviders() && readerRegistry.hasProvider("vyla") ? readerRegistry.getProvider("vyla") : null;
    const weebcentralProvider = readerRegistry.hasProviders() && readerRegistry.hasProvider("weebcentral") ? readerRegistry.getProvider("weebcentral") : null;
    const mangapillProvider = readerRegistry.hasProviders() && readerRegistry.hasProvider("mangapill") ? readerRegistry.getProvider("mangapill") : null;
    const mangadexProvider = readerRegistry.hasProviders() && readerRegistry.hasProvider("mangadex") ? readerRegistry.getProvider("mangadex") : null;

    // 1. If MangaPill ID (e.g. '2085/jujutsu-kaisen' or contains '/' or provider=mangapill), try MangaPill directly
    if (mangapillProvider && (id.includes("/") || req.query.provider === "mangapill")) {
      try {
        const mpData = await mangapillProvider.details(id);
        if (mpData && mpData.chapters && mpData.chapters.length > 0) {
          mangaData = mpData;
        }
      } catch (e) {
        console.warn(`[Manga Controller] MangaPill direct details failed for '${id}':`, e.message);
      }
    }

    // 2. If alphanumeric (Atsu/Vyla ID), try Vyla directly
    if (!mangaData && vylaProvider && (!/^\d+$/.test(id) || req.query.provider === "vyla")) {
      try {
        const vData = await vylaProvider.details(id);
        if (vData && vData.chapters && vData.chapters.length > 0) {
          mangaData = vData;
        }
      } catch (e) {
        console.warn(`[Manga Controller] Vyla direct details failed for '${id}':`, e.message);
      }
    }

    // 3. If id is a WeebCentral ULID (26 chars), try WeebCentral directly
    if (!mangaData && weebcentralProvider && /^[0-9A-Z]{26}$/i.test(id)) {
      try {
        const wcData = await weebcentralProvider.details(id);
        if (wcData && wcData.chapters && wcData.chapters.length > 0) {
          mangaData = wcData;
        }
      } catch (e) {
        console.warn(`[Manga Controller] WeebCentral direct details failed for '${id}':`, e.message);
      }
    }

    // 4. If id is a MangaDex UUID, try MangaDex directly
    if (!mangaData && mangadexProvider && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      try {
        const mdData = await mangadexProvider.details(id);
        if (mdData && mdData.chapters && mdData.chapters.length > 0) {
          mangaData = mdData;
        }
      } catch (e) {
        console.warn(`[Manga Controller] MangaDex UUID details failed for '${id}':`, e.message);
      }
    }

    // 4. If still no chapters, resolve title via AniList or requestedTitle and bridge across multi-provider cascade
    if (!mangaData || !mangaData.chapters || mangaData.chapters.length === 0) {
      let titleToSearch = requestedTitle;
      let anilistData = null;

      if (/^\d+$/.test(id)) {
        try {
          anilistData = await anilistProvider.fetchMangaDetails(id);
          if (anilistData) {
            titleToSearch = anilistData.titles?.english || anilistData.title || anilistData.name || titleToSearch;
          }
        } catch (e) {
          console.warn(`[Manga Controller] AniList lookup failed for '${id}':`, e.message);
        }
      } else if (!titleToSearch && vylaProvider) {
        // Attempt getting metadata title from Vyla even if chapters failed
        try {
          const partial = await vylaProvider.details(id);
          if (partial?.title) titleToSearch = partial.title;
        } catch {
          // Ignore fallback title lookup error
        }
      }

      if (titleToSearch) {
        // 4a. Primary Backup: WeebCentral (largest complete archive, zero Cloudflare challenge, uncompressed planeptune CDN panels)
        if (weebcentralProvider) {
          try {
            const wcSearch = await weebcentralProvider.search(titleToSearch, 1);
            if (wcSearch?.results?.length > 0) {
              const matchedId = wcSearch.results[0].id;
              const wcData = await weebcentralProvider.details(matchedId);
              if (wcData && wcData.chapters && wcData.chapters.length > 0) {
                mangaData = wcData;
                if (anilistData) {
                  mangaData.synopsis = anilistData.overview || mangaData.synopsis;
                  mangaData.cover = anilistData.cover || mangaData.cover;
                  mangaData.genres = (mangaData.genres && mangaData.genres.length) ? mangaData.genres : anilistData.genres?.map(g => g.name || g);
                }
              }
            }
          } catch (e) {
            console.warn(`[Manga Controller] WeebCentral title bridge failed for '${titleToSearch}':`, e.message);
          }
        }

        // 4b. Secondary Backup: MangaPill (ultra-fast CDN panels, zero Cloudflare challenge)
        if ((!mangaData || !mangaData.chapters || mangaData.chapters.length === 0) && mangapillProvider) {
          try {
            const mpSearch = await mangapillProvider.search(titleToSearch, 1);
            if (mpSearch?.results?.length > 0) {
              const matchedId = mpSearch.results[0].id;
              const mpData = await mangapillProvider.details(matchedId);
              if (mpData && mpData.chapters && mpData.chapters.length > 0) {
                mangaData = mpData;
                if (anilistData) {
                  mangaData.synopsis = anilistData.overview || mangaData.synopsis;
                  mangaData.cover = anilistData.cover || mangaData.cover;
                }
              }
            }
          } catch (e) {
            console.warn(`[Manga Controller] MangaPill title bridge failed for '${titleToSearch}':`, e.message);
          }
        }

        // 4c. Tertiary Backup: MangaDex (scanlation groups, community translations)
        if ((!mangaData || !mangaData.chapters || mangaData.chapters.length === 0) && mangadexProvider) {
          try {
            const mdSearch = await mangadexProvider.search(titleToSearch, 1, 5);
            if (mdSearch?.results?.length > 0) {
              const matchedId = mdSearch.results[0].id;
              const mdData = await mangadexProvider.details(matchedId);
              if (mdData && mdData.chapters && mdData.chapters.length > 0) {
                mangaData = mdData;
                if (anilistData) {
                  mangaData.synopsis = anilistData.overview || mangaData.synopsis;
                  mangaData.cover = anilistData.cover || mangaData.cover;
                  mangaData.genres = (mangaData.genres && mangaData.genres.length) ? mangaData.genres : anilistData.genres?.map(g => g.name || g);
                }
              }
            }
          } catch (e) {
            console.warn(`[Manga Controller] MangaDex title bridge failed for '${titleToSearch}':`, e.message);
          }
        }

        // 4d. Quaternary Backup: Vyla by title
        if ((!mangaData || !mangaData.chapters || mangaData.chapters.length === 0) && vylaProvider) {
          try {
            const vSearch = await vylaProvider.search(titleToSearch, 1);
            if (vSearch?.results?.length > 0) {
              const matchedId = vSearch.results[0].id;
              const vData = await vylaProvider.details(matchedId);
              if (vData && vData.chapters && vData.chapters.length > 0) {
                mangaData = vData;
                if (anilistData) {
                  mangaData.synopsis = anilistData.overview || mangaData.synopsis;
                  mangaData.cover = anilistData.cover || mangaData.cover;
                }
              }
            }
          } catch (e) {
            console.warn(`[Manga Controller] Vyla title bridge failed for '${titleToSearch}':`, e.message);
          }
        }
      }

      // 3c. If chapters still not found, return AniList metadata if available
      if (!mangaData && anilistData) {
        anilistData.cover = anilistData.poster_path || anilistData.coverImage?.extraLarge || requestedCover || "";
        anilistData.chapters = [];
        return res.json({ success: true, ...anilistData });
      }
    }

    if (mangaData) {
      const resp = { success: true, ...mangaData };
      if (requestedCover && !resp.cover) resp.cover = requestedCover;
      toCache(detailsCache, cacheKey, resp);
      return res.json(resp);
    }

    // Graceful fallback if completely unavailable
    return res.status(200).json({
      success: true,
      id: id,
      title: requestedTitle || "Manga",
      englishTitle: requestedTitle || "Manga",
      cover: requestedCover || "",
      synopsis: "Details temporarily unavailable from upstream provider.",
      chapters: [],
      provider: "none",
      message: "Title details temporarily unavailable from upstream provider"
    });
  } catch (err) {
    console.error("[Manga Controller] getDetails failed:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
}

// ── Chapter List (ReaderProvider) ─────────────────────────────────────────────

/**
 * GET /api/manga/chapters/:id
 *
 * Query params:
 *   provider  — preferred provider name (optional; registry handles fallback)
 *   page      — page number (default 1)
 *   limit     — chapters per page (default 30)
 *   group     — filter by scanlation group (optional)
 *   sort      — 'asc' | 'desc' (default 'desc')
 *
 * The :id here is the provider-specific series ID (not AniList ID).
 * The frontend must resolve the mapping from AniList ID → provider ID
 * by calling the search() endpoint and selecting the correct result,
 * or via a future mapping layer (Phase 4).
 */
export async function getChapters(req, res) {
  const rawParam = req.params?.id || req.params?.mangaPath || (req.params && req.params[0]) || "";
  const id = Array.isArray(rawParam) ? rawParam.join("/") : String(rawParam || "").trim();
  const {
    provider: preferredProvider,
    page    = "1",
    limit,
    group,
    sort    = "desc",
  } = req.query;

  if (!id) return res.status(400).json({ success: false, error: "Series ID is required" });

  const options = {
    page:  parseInt(page) || 1,
    limit: limit ? (parseInt(limit) || 10000) : 10000,
    sort:  sort === "asc" ? "asc" : "desc",
    title: req.query.title || req.query.q || "",
    ...(group ? { group } : {}),
  };

  const cacheKey = `chapters-${id}-${preferredProvider || "any"}-${options.page}-${options.sort}-${group || ""}`;
  const cached = fromCache(chaptersCache, cacheKey, CACHE_TTL.chapters);
  if (cached) return res.json(cached);

  // If no providers are registered yet, return an informative empty response
  if (!readerRegistry.hasProviders()) {
    return res.json({
      id,
      chapters: [],
      page: options.page,
      totalPages: 0,
      provider: "none",
      message: "No reader providers are registered yet. Providers will be added in Phase 2.",
    });
  }

  try {
    let result;

    if (preferredProvider) {
      // Try requested provider first, fall back to registry chain on failure
      try {
        const providerInstance = readerRegistry.getProvider(preferredProvider);
        result = await providerInstance.chapters(id, options);
      } catch (err) {
        console.warn(`[Manga Controller] Preferred provider '${preferredProvider}' failed: ${err.message}. Falling back.`);
        result = await readerRegistry.executeWithFallback("chapters", id, options);
      }
    } else {
      result = await readerRegistry.executeWithFallback("chapters", id, options);
    }

    toCache(chaptersCache, cacheKey, result);
    res.json(result);
  } catch (err) {
    console.error("[Manga Controller] getChapters failed:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
}

// ── Chapter Pages (ReaderProvider) ───────────────────────────────────────────

/**
 * GET /api/manga/pages/:chapterId
 *
 * Query params:
 *   provider — preferred provider name (optional)
 *
 * :chapterId is the provider-specific chapter ID.
 */
export async function getChapterPages(req, res) {
  let rawChapterId = req.query.chapterId || req.params.chapterId;
  let mangaId = req.query.mangaId || req.params.mangaId;

  // Support wildcard paths (/read/*chapterPath or /pages/*chapterPath) where chapterId contains slashes
  const wildPath = req.params.chapterPath || (req.params[0] ? req.params[0] : null);
  if (!rawChapterId && wildPath) {
    if (Array.isArray(wildPath)) {
      rawChapterId = wildPath.join("/");
    } else if (typeof wildPath === "string") {
      rawChapterId = wildPath;
    }
  }

  const actualChapterId = rawChapterId && rawChapterId.includes(":") ? rawChapterId.split(":")[1] : rawChapterId;
  const preferredProvider = req.query.provider;

  if (!actualChapterId) return res.status(400).json({ success: false, error: "Chapter ID is required" });

  const cacheKey = `pages-${mangaId || ""}-${actualChapterId}-${preferredProvider || "any"}`;
  const cached = fromCache(pagesCache, cacheKey, CACHE_TTL.pages);
  if (cached) return res.json(cached);

  if (!readerRegistry.hasProviders()) {
    return res.json({
      chapterId: actualChapterId,
      pages: [],
      provider: "none",
      message: "No reader providers are registered yet.",
    });
  }

  try {
    let result;
    let targetProvider = preferredProvider;
    if (!targetProvider) {
      if (/^[0-9A-Z]{26}$/i.test(actualChapterId)) {
        targetProvider = "weebcentral";
      } else if (/^\d+-\d+[~/]/.test(actualChapterId) || actualChapterId.includes("chapter-") || actualChapterId.includes("jujutsu-kaisen") || actualChapterId.includes("one-piece")) {
        targetProvider = "mangapill";
      } else if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(actualChapterId)) {
        targetProvider = "mangadex";
      }
    }

    if (targetProvider && readerRegistry.hasProvider(targetProvider)) {
      try {
        const providerInstance = readerRegistry.getProvider(targetProvider);
        result = await providerInstance.chapterPages(actualChapterId, mangaId);
      } catch (err) {
        console.warn(`[Manga Controller] Target provider '${targetProvider}' failed: ${err.message}. Falling back.`);
        result = await readerRegistry.executeWithFallback("chapterPages", actualChapterId, mangaId);
      }
    } else {
      result = await readerRegistry.executeWithFallback("chapterPages", actualChapterId, mangaId);
    }

    toCache(pagesCache, cacheKey, result);
    res.json(result);
  } catch (err) {
    console.error("[Manga Controller] getChapterPages failed:", err.message);
    // Never send HTTP 500 to reader for missing/unscanned chapters or text light novels.
    // Return clean 200 payload with empty pages array so frontend displays the adaptation helper
    return res.status(200).json({
      chapterId: actualChapterId,
      mangaId: mangaId || null,
      pages: [],
      total: 0,
      provider: preferredProvider || "vyla",
      message: err.message || "No pages available for this chapter."
    });
  }
}

/**
 * GET /api/manga/image?url=...
 * High-performance image proxy that strips Cross-Origin Resource Policy (CORP) blocks
 * and streams CDN images to the browser with Access-Control-Allow-Origin: *
 */
export async function proxyMangaImage(req, res) {
  const targetUrl = req.query.url;
  if (!targetUrl || (!targetUrl.startsWith("http://") && !targetUrl.startsWith("https://"))) {
    return res.status(400).send("Valid 'url' query param is required");
  }

  try {
    let referer = "https://atsu.moe/";
    if (targetUrl.includes("readdetectiveconan.com") || targetUrl.includes("mangapill.com")) {
      referer = "https://mangapill.com/";
    } else if (targetUrl.includes("planeptune.us") || targetUrl.includes("weebcentral.com")) {
      referer = "https://weebcentral.com/";
    } else if (targetUrl.includes("anilist.co")) {
      referer = "https://anilist.co/";
    } else if (targetUrl.includes("mangadex.org")) {
      referer = "https://mangadex.org/";
    } else {
      try {
        const u = new URL(targetUrl);
        referer = `${u.origin}/`;
      } catch {
        // Fallback default referer
      }
    }

    const upstream = await fetch(targetUrl, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Referer": referer,
        "Accept": "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
      },
    });

    if (!upstream.ok) {
      return res.status(upstream.status).send(`Upstream error: ${upstream.status}`);
    }

    const contentType = upstream.headers.get("content-type") || "image/webp";
    res.setHeader("Content-Type", contentType);
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    res.setHeader("Cross-Origin-Embedder-Policy", "unsafe-none");
    res.setHeader("Cache-Control", "public, max-age=2592000, immutable");

    const arrayBuf = await upstream.arrayBuffer();
    return res.send(Buffer.from(arrayBuf));
  } catch (err) {
    console.error("[Manga Controller] proxyMangaImage error:", err.message);
    res.status(502).send("Proxy fetch failed");
  }
}

// ── Provider Health ───────────────────────────────────────────────────────────

/**
 * GET /api/manga/providers/health
 * Returns current health status of all registered reader providers.
 */
export async function getProvidersHealth(req, res) {
  try {
    const health = readerRegistry.getHealth();
    const providers = readerRegistry.list();

    res.json({
      providers,
      health,
      summary: {
        total: providers.length,
        healthy: providers.filter(p => health[p.name]?.available).length,
        unhealthy: providers.filter(p => !health[p.name]?.available).length,
      },
    });
  } catch (err) {
    console.error("[Manga Controller] getProvidersHealth failed:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * GET /api/manga/providers/search?q=&page=
 * Search for a manga directly across a specific provider (for mapping/lookup).
 * Used by the frontend to find provider IDs for a given AniList ID.
 */
export async function searchProvider(req, res) {
  const query = (req.query.q || "").trim();
  const page  = parseInt(req.query.page) || 1;
  const providerName = req.query.provider;

  if (!query) return res.status(400).json({ success: false, error: "'q' is required" });

  if (!readerRegistry.hasProviders()) {
    return res.json({ results: [], provider: "none" });
  }

  try {
    let result;
    if (providerName) {
      const providerInstance = readerRegistry.getProvider(providerName);
      result = await providerInstance.search(query, page);
    } else {
      result = await readerRegistry.executeWithFallback("search", query, page);
    }
    res.json(result);
  } catch (err) {
    console.error("[Manga Controller] searchProvider failed:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
}
