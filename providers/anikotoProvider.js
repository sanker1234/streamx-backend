// streamx-backend/providers/anikotoProvider.js
import axios from "axios";
import { EpisodeProvider } from "./base/EpisodeProvider.js";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { registry } from "./providerRegistry.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const mappingsPath = path.resolve(__dirname, "../config/anikoto_mappings.json");

function parseSearchQuery(q) {
  if (!q) return { seasonNum: null };
  let baseQuery = q.toLowerCase();
  let seasonNum = null;
  const seasonPatterns = [
    /\bseason\s*(\d+)\b/i,
    /\bs(\d+)\b/i,
    /\bpart\s*(\d+)\b/i,
    /\bcour\s*(\d+)\b/i,
    /\b(\d+)th\s*season/i,
    /\b(\d+)\b/i
  ];
  for (const pattern of seasonPatterns) {
    const match = baseQuery.match(pattern);
    if (match) {
      seasonNum = parseInt(match[1]);
      break;
    }
  }
  return { seasonNum };
}

export class AnikotoEpisodeProvider extends EpisodeProvider {
  constructor(name = "anikoto") {
    super(name);
    this.cache = new Map(); // seriesId -> { data, ts, rawData }
  }

  _decodeHtmlEntities(str) {
    if (!str || typeof str !== "string") return "";
    return str
      .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
      .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
      .replace(/&apos;/gi, "'")
      .replace(/&quot;/gi, '"')
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">");
  }

  _normalizeTitle(t) {
    if (!t) return "";
    return this._decodeHtmlEntities(t)
      .toLowerCase()
      .replace(/['’`]/g, " ")
      .replace(/[^a-z0-9]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  async _searchAnikoto(query) {
    if (!query) return [];
    console.log(`[Anikoto Provider] Searching Anikoto for: "${query}"`);
    try {
      const res = await axios.get(`https://anikototv.to/search?keyword=${encodeURIComponent(query)}`, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
        },
        timeout: 10000
      });
      const html = res.data;
      const itemRegex = /data-tip="(\d+)"[^>]*>\s*<a href="([^"]+)"/g;
      let match;
      const results = [];
      while ((match = itemRegex.exec(html)) !== null) {
        const id = parseInt(match[1]);
        const href = match[2];
        const watchMatch = href.match(/\/watch\/([^/]+)/);
        const slug = watchMatch ? watchMatch[1] : "";

        const subHtml = html.substring(match.index, match.index + 2000);
        const titleMatch = subHtml.match(/class="name d-title"[^>]*href="[^"]*"[^>]*data-jp="([^"]*)"[^>]*>([^<]+)<\/a>/);
        const titleJp = titleMatch ? this._decodeHtmlEntities(titleMatch[1]).trim() : "";
        const titleEn = titleMatch ? this._decodeHtmlEntities(titleMatch[2]).trim() : "";

        results.push({ id, slug, titleEn, titleJp });
      }
      return results;
    } catch (err) {
      console.warn(`[Anikoto Provider] Search failed for "${query}":`, err.message);
      return [];
    }
  }

  _scoreCandidate(cand, targetNorms) {
    let bestScore = 0;
    const candNorms = [
      this._normalizeTitle(cand.titleEn),
      this._normalizeTitle(cand.titleJp),
      this._normalizeTitle(cand.slug.replace(/-/g, " ").replace(/\s+[a-z0-9]{5}$/, ""))
    ].filter(Boolean);

    for (const tNorm of targetNorms) {
      if (!tNorm) continue;
      const tTokens = new Set(tNorm.split(" ").filter(Boolean));

      for (const cNorm of candNorms) {
        if (tNorm === cNorm) {
          bestScore = Math.max(bestScore, 100);
          continue;
        }
        if (tNorm.includes(cNorm) || cNorm.includes(tNorm)) {
          const shorter = Math.min(tNorm.length, cNorm.length);
          const longer = Math.max(tNorm.length, cNorm.length);
          bestScore = Math.max(bestScore, 50 + (shorter / longer) * 40);
          continue;
        }

        const cTokens = new Set(cNorm.split(" ").filter(Boolean));
        if (tTokens.size === 0 || cTokens.size === 0) continue;

        let shared = 0;
        for (const tok of tTokens) {
          if (cTokens.has(tok)) shared++;
        }
        if (shared >= 2 || (shared === 1 && Math.max(tTokens.size, cTokens.size) === 1)) {
          const union = new Set([...tTokens, ...cTokens]).size;
          const jaccard = shared / union;
          const coverage = shared / Math.min(tTokens.size, cTokens.size);
          bestScore = Math.max(bestScore, jaccard * 65 + coverage * 20);
        }
      }
    }

    return bestScore;
  }

  async _verifyCandidatesByAniId(aniId, scoredCandidates, verifiedCache) {
    const toVerify = scoredCandidates
      .filter(c => !verifiedCache.has(c.id))
      .slice(0, 6);

    if (toVerify.length === 0) return null;

    const checks = await Promise.allSettled(
      toVerify.map(async (cand) => {
        console.log(`[Anikoto Provider] Verifying candidate ${cand.titleEn || cand.slug} (ID: ${cand.id}) via API...`);
        const res = await axios.get(`https://anikotoapi.site/series/${cand.id}`, { timeout: 5000 });
        const aniIdField = res.data?.ok ? res.data?.data?.anime?.ani_id : null;
        verifiedCache.set(cand.id, aniIdField ? String(aniIdField) : "");
        return { cand, aniIdField: aniIdField ? String(aniIdField) : "" };
      })
    );

    for (const outcome of checks) {
      if (outcome.status === "fulfilled" && outcome.value.aniIdField === String(aniId)) {
        console.log(`[Anikoto Provider] Exact AniList ID match: ${outcome.value.cand.id}`);
        return outcome.value.cand.id;
      }
    }

    return null;
  }

  async _mapAniListToAnikoto(aniId, target) {
    const primaryTerms = new Set();
    const secondaryTerms = new Set();
    const pushTitleVariants = (set, rawTitle) => {
      if (!rawTitle || typeof rawTitle !== "string") return;
      const clean = rawTitle.trim();
      if (!clean) return;
      set.add(clean);
      const deDashed = clean.replace(/[–—]/g, " ").replace(/\s+/g, " ").trim();
      if (deDashed !== clean) set.add(deDashed);
    };

    pushTitleVariants(primaryTerms, target.titles?.english);
    pushTitleVariants(primaryTerms, target.titles?.romaji);
    pushTitleVariants(primaryTerms, target.titles?.userPreferred);
    pushTitleVariants(secondaryTerms, target.titles?.native);
    if (target.title) {
      if (typeof target.title === "string") pushTitleVariants(primaryTerms, target.title);
      else {
        pushTitleVariants(primaryTerms, target.title.english);
        pushTitleVariants(primaryTerms, target.title.romaji);
        pushTitleVariants(secondaryTerms, target.title.native);
      }
    }
    if (target.synonyms) {
      target.synonyms.forEach(syn => {
        if (syn && syn.length > 3) {
          pushTitleVariants(secondaryTerms, syn);
        }
      });
    }

    const candidatesMap = new Map();
    const verifiedCache = new Map(); // cand.id -> ani_id string ("" if missing/failed)

    const buildTargetNorms = () => {
      const norms = [];
      for (const t of [target.titles?.english, target.titles?.romaji, target.titles?.userPreferred, target.titles?.native]) {
        const n = this._normalizeTitle(t);
        if (n) norms.push(n);
      }
      for (const term of primaryTerms) {
        const n = this._normalizeTitle(term);
        if (n) norms.push(n);
      }
      for (const term of secondaryTerms) {
        const n = this._normalizeTitle(term);
        if (n) norms.push(n);
      }
      return Array.from(new Set(norms));
    };

    const scoreAndFindExactMatch = async () => {
      const candidates = Array.from(candidatesMap.values());
      if (candidates.length === 0) return { exactId: null, scored: [] };

      const targetNorms = buildTargetNorms();
      const scored = candidates.map(cand => ({
        ...cand,
        score: this._scoreCandidate(cand, targetNorms)
      }));
      scored.sort((a, b) => b.score - a.score);

      // Prioritize exact AniList ID verification first for top relevant candidates (never trust stale title guesses before checking ani_id)
      const highPotential = scored.filter(c => c.score >= 25);
      const poolToVerify = highPotential.length > 0 ? highPotential : scored.slice(0, 5);
      const exactId = await this._verifyCandidatesByAniId(aniId, poolToVerify, verifiedCache);
      return { exactId, scored };
    };

    // 1. Run primary searches in parallel first for low latency
    const primaryResultsList = await Promise.all(
      Array.from(primaryTerms).map(term => this._searchAnikoto(term))
    );
    for (const results of primaryResultsList) {
      for (const item of results) candidatesMap.set(item.id, item);
    }

    const firstPass = await scoreAndFindExactMatch();
    if (firstPass.exactId) return firstPass.exactId;

    // 2. Query synonyms & relation prequel/sequel titles only if primary searches didn't resolve an exact ani_id match
    const targetSeason = parseSearchQuery(target.titles?.romaji || target.titles?.userPreferred || "").seasonNum;
    if (target.relations && target.relations.length > 0) {
      const relationIdsToQuery = target.relations
        .filter(rel => ["PREQUEL", "SEQUEL"].includes(rel.relationType) && rel.id)
        .slice(0, 2)
        .map(rel => rel.id);

      const relMetas = await Promise.allSettled(
        relationIdsToQuery.map(relId => registry.get("anime", "metadata").fetchDetails(relId))
      );

      for (const outcome of relMetas) {
        if (outcome.status !== "fulfilled" || !outcome.value) continue;
        const relMeta = outcome.value;
        const relTitles = [
          relMeta.titles?.english,
          relMeta.titles?.romaji,
          relMeta.titles?.userPreferred,
          ...(relMeta.synonyms || [])
        ].filter(Boolean);

        const relSeason = parseSearchQuery(relMeta.titles?.romaji || relMeta.titles?.userPreferred || "").seasonNum;
        for (const t of relTitles) {
          const cleanT = t.trim();
          if (cleanT.length > 3) {
            secondaryTerms.add(cleanT);
            if (relSeason && targetSeason) {
              const rx = new RegExp(`\\b${relSeason}\\b`, "g");
              const targetSynonym = cleanT.replace(rx, String(targetSeason));
              if (targetSynonym !== cleanT) secondaryTerms.add(targetSynonym);
            }
          }
        }
      }
    }

    const remainingTerms = Array.from(secondaryTerms).filter(t => !primaryTerms.has(t));
    if (remainingTerms.length > 0) {
      const secondaryResultsList = await Promise.all(
        remainingTerms.map(term => this._searchAnikoto(term))
      );
      for (const results of secondaryResultsList) {
        for (const item of results) candidatesMap.set(item.id, item);
      }
    }

    const secondPass = await scoreAndFindExactMatch();
    if (secondPass.exactId) return secondPass.exactId;

    if (secondPass.scored.length === 0) {
      console.log("[Anikoto Provider] No search candidates found on Anikoto TV site.");
      return null;
    }

    // 3. Fallback to strong title match ONLY if candidate has no conflicting ani_id
    const safeTitleFallback = secondPass.scored.find(c => {
      if (c.score < 85) return false;
      const verifiedAni = verifiedCache.get(c.id);
      return !verifiedAni || verifiedAni === String(aniId);
    });
    if (safeTitleFallback) {
      console.log(`[Anikoto Provider] Fallback to title-based match: ${safeTitleFallback.titleEn} (ID: ${safeTitleFallback.id}, score: ${safeTitleFallback.score.toFixed(1)})`);
      return safeTitleFallback.id;
    }

    return null;
  }

  /**
   * Resolves AniList ID to Anikoto ID.
   * Checks local mappings file first, falls back to scanning recent-anime.
   */
  async getAnikotoId(aniId) {
    const aniIdStr = String(aniId);
    if (fs.existsSync(mappingsPath)) {
      try {
        const mappings = JSON.parse(fs.readFileSync(mappingsPath, "utf-8"));
        if (mappings[aniIdStr]) {
          return mappings[aniIdStr];
        }
      } catch (err) {
        console.error("Failed to read mappings file:", err.message);
      }
    }

    console.log(`[Anikoto Provider] Cache miss for AniList ID ${aniIdStr}. Searching Anikoto by title...`);
    
    // Fetch detailed metadata from AniList
    let targetMetadata;
    try {
      const metadataProvider = registry.get("anime", "metadata");
      targetMetadata = await metadataProvider.fetchDetails(aniId);
    } catch (err) {
      console.warn(`[Anikoto Provider] Failed to fetch AniList details for ${aniIdStr}:`, err.message);
    }

    if (!targetMetadata) {
      const err = new Error(`Failed to resolve metadata for AniList ID ${aniIdStr} to start mapping.`);
      err.errorType = "metadata_error";
      throw err;
    }

    // Resolve mapped ID
    const mappedId = await this._mapAniListToAnikoto(aniId, targetMetadata);
    if (!mappedId) {
      const err = new Error(`Anime with AniList ID ${aniIdStr} is not available on Anikoto (mapping failed).`);
      err.errorType = "not_mapped";
      throw err;
    }

    // Write to cache
    let currentMappings = {};
    if (fs.existsSync(mappingsPath)) {
      try {
        currentMappings = JSON.parse(fs.readFileSync(mappingsPath, "utf-8"));
      } catch (e) {}
    }
    currentMappings[aniIdStr] = mappedId;
    try {
      fs.writeFileSync(mappingsPath, JSON.stringify(currentMappings, null, 2), "utf-8");
      console.log(`[Anikoto Provider] Saved mapping: AniList ID ${aniIdStr} -> Anikoto ID ${mappedId}`);
    } catch (err) {
      console.error("[Anikoto Provider] Failed to write mappings cache file:", err.message);
    }

    return mappedId;
  }

  /**
   * Fetch episodes for a specific media item.
   * @param {string|number} id - AniList ID
   */
  async fetchEpisodes(id) {
    try {
      const seriesId = await this.getAnikotoId(id);

      const now = Date.now();
      const cached = this.cache.get(seriesId);
      if (cached && now - cached.ts < 600000) { // 10 minutes cache TTL
        console.log(`[Anikoto Provider] Serving episodes for series ${seriesId} from cache`);
        return cached.data;
      }

      console.log(`[Anikoto Provider] Fetching series details for series ID ${seriesId}...`);
      const res = await axios.get(`https://anikotoapi.site/series/${seriesId}`, { timeout: 10000 });
      if (!res.data || !res.data.ok || !res.data.data) {
        throw new Error("Invalid series response from Anikoto API");
      }

      const episodes = (res.data.data.episodes || []).map(ep => ({
        id: String(ep.id),
        episode_number: ep.number,
        title: ep.title || `Episode ${ep.number}`,
        overview: "",
        still: "",
        air_date: ep.updated_at || ""
      }));

      const result = {
        provider: "anikoto",
        episodes: episodes
      };

      this.cache.set(seriesId, { data: result, ts: now, rawData: res.data.data });
      return result;
    } catch (err) {
      console.error(`[Anikoto Provider] fetchEpisodes failed:`, err.message);
      if (err.response) {
        if (err.response.status === 429) {
          const wrapped = new Error("Anikoto API rate limit exceeded (429). Please wait a minute and retry.");
          wrapped.errorType = "rate_limited";
          throw wrapped;
        }
        if (err.response.status === 403) {
          const wrapped = new Error("Anikoto API returned forbidden (403). Access blocked.");
          wrapped.errorType = "blocked";
          throw wrapped;
        }
      }
      if (!err.errorType) {
        const msg = String(err.message || "").toLowerCase();
        err.errorType = (err.code === "ECONNABORTED" || msg.includes("timeout")) ? "timeout" : "provider_error";
      }
      throw err;
    }
  }

  /**
   * Fetch specific source information for an episode.
   * @param {string} episodeId
   * @param {string} [animeId] - AniList ID passed from client to identify series
   */
  async fetchEpisodeSources(episodeId, animeId) {
    try {
      const epIdNum = parseInt(episodeId);
      let seriesId = null;

      if (animeId) {
        try {
          seriesId = await this.getAnikotoId(animeId);
        } catch (e) {
          console.warn(`[Anikoto Provider] Could not map animeId ${animeId} during sources fetch:`, e.message);
        }
      }

      let seriesData = null;

      if (seriesId) {
        const cached = this.cache.get(seriesId);
        if (cached) {
          seriesData = cached.rawData;
        } else {
          console.log(`[Anikoto Provider] Cache miss for series ${seriesId} during sources fetch. Fetching...`);
          const res = await axios.get(`https://anikotoapi.site/series/${seriesId}`, { timeout: 10000 });
          if (res.data && res.data.ok && res.data.data) {
            seriesData = res.data.data;
            const episodes = (seriesData.episodes || []).map(ep => ({
              id: String(ep.id),
              episode_number: ep.number,
              title: ep.title || `Episode ${ep.number}`,
              overview: "",
              still: "",
              air_date: ep.updated_at || ""
            }));
            this.cache.set(seriesId, {
              data: { provider: "anikoto", episodes },
              ts: Date.now(),
              rawData: seriesData
            });
          }
        }
      }

      // Check all cached entries if seriesData is still not found
      if (!seriesData) {
        for (const entry of this.cache.values()) {
          if (entry.rawData && entry.rawData.episodes) {
            const found = entry.rawData.episodes.find(ep => 
              ep.id === epIdNum || 
              String(ep.id) === String(episodeId) || 
              ep.number === epIdNum || 
              ep.episode_number === epIdNum
            );
            if (found) {
              seriesData = entry.rawData;
              break;
            }
          }
        }
      }

      if (!seriesData || !seriesData.episodes) {
        throw new Error("Episode details or series not found in cache. Load the episode list first.");
      }

      // Find episode by exact ID or by episode number
      const episode = seriesData.episodes.find(ep => 
        ep.id === epIdNum || 
        String(ep.id) === String(episodeId) || 
        ep.number === epIdNum || 
        ep.episode_number === epIdNum
      );
      if (!episode) {
        throw new Error(`Episode ${episodeId} not found in series.`);
      }

      const sources = [];
      const embedUrl = episode.embed_url || {};

      if (embedUrl.sub) {
        sources.push({
          url: embedUrl.sub,
          quality: "SUB",
          isEmbed: true
        });
      }

      if (embedUrl.dub) {
        sources.push({
          url: embedUrl.dub,
          quality: "DUB",
          isEmbed: true
        });
      }

      if (embedUrl.hsub) {
        sources.push({
          url: embedUrl.hsub,
          quality: "Hard SUB",
          isEmbed: true
        });
      }

      if (sources.length === 0) {
        throw new Error("No video embed links found for this episode.");
      }

      return {
        headers: {
          "Referer": "https://anikototv.to/",
          "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
        },
        sources: sources,
        subtitles: []
      };
    } catch (err) {
      console.error(`[Anikoto Provider] fetchEpisodeSources failed:`, err.message);
      throw err;
    }
  }
}
