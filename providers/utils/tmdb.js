// streamx-backend/providers/utils/tmdb.js
/**
 * TMDB API utilities for upstream scrapers.
 * Supports resilient offline/blocked fallback via registered metadata so that
 * scrapers do not fail when api.themoviedb.org is blocked or offline.
 */
const { getTmdbApiKey } = require('./tmdbKey');

const TMDB_BASE = 'https://api.themoviedb.org/3';
const cache = new Map();
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

// Title registry: maps tmdbId -> { title, year, imdbId, externalIds }
const knownTitles = new Map([
  ["811941", { title: "Devara: Part 1", year: "2024", imdbId: "tt20224588" }],
  ["579974", { title: "RRR", year: "2022", imdbId: "tt8178634" }],
  ["823219", { title: "Pushpa 2 - The Rule", year: "2024", imdbId: "tt15406086" }],
  ["1022789", { title: "Kalki 2898 AD", year: "2024", imdbId: "tt12735488" }],
  ["894803", { title: "Sita Ramam", year: "2022", imdbId: "tt20850406" }],
  ["1112426", { title: "Stree 2", year: "2024", imdbId: "tt27443187" }],
  ["550", { title: "Fight Club", year: "1999", imdbId: "tt0137523" }],
  ["1396", { title: "Breaking Bad", year: "2008", imdbId: "tt0903747" }],
  ["1399", { title: "Game of Thrones", year: "2011", imdbId: "tt0944947" }]
]);

function registerKnownTitle(tmdbId, title, year = null, imdbId = null) {
  if (!tmdbId || !title) return;
  const idStr = String(tmdbId).trim();
  const existing = knownTitles.get(idStr) || {};
  knownTitles.set(idStr, {
    title: String(title).trim(),
    year: year ? String(year).trim() : existing.year || null,
    imdbId: imdbId || existing.imdbId || null
  });
}

function getKnownTitle(tmdbId) {
  if (!tmdbId) return null;
  return knownTitles.get(String(tmdbId).trim()) || null;
}

function getCached(key) {
  const item = cache.get(key);
  if (!item) return null;
  if (Date.now() - item.ts > CACHE_TTL_MS) {
    cache.delete(key);
    return null;
  }
  return item.data;
}

function setCached(key, data) {
  cache.set(key, { data, ts: Date.now() });
}

/**
 * Fetch detailed metadata for a movie or TV show from TMDB.
 * Falls back gracefully to registered title/year if TMDB network fails.
 */
async function getDetails(mediaType, tmdbId) {
  const type = mediaType === 'tv' || mediaType === 'series' ? 'tv' : 'movie';
  const idStr = String(tmdbId || "").trim();
  const cacheKey = `details:${type}:${idStr}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const apiKey = getTmdbApiKey();
  const url = `${TMDB_BASE}/${type}/${idStr}?api_key=${apiKey}&append_to_response=external_ids`;

  try {
    const res = await fetch(url, {
      headers: { 'Accept': 'application/json' },
      signal: AbortSignal.timeout(6000)
    });
    if (res.ok) {
      const data = await res.json();
      setCached(cacheKey, data);
      return data;
    }
  } catch (err) {
    // TMDB network unreachable or blocked
    console.warn(`[utils/tmdb] TMDB network call failed for ${type}:${idStr} (${err.message}) - checking title registry`);
  }

  // Resilient fallback: check known title registry
  const known = getKnownTitle(idStr);
  if (known) {
    const fallbackData = {
      id: idStr,
      title: known.title,
      name: known.title,
      release_date: known.year ? `${known.year}-01-01` : '2024-01-01',
      first_air_date: known.year ? `${known.year}-01-01` : '2024-01-01',
      imdb_id: known.imdbId || null,
      external_ids: {
        imdb_id: known.imdbId || null
      }
    };
    setCached(cacheKey, fallbackData);
    return fallbackData;
  }

  return null;
}

/**
 * Resolve IMDb ID (e.g. "tt0137523") for a TMDB media item.
 */
async function resolveImdbId(mediaType, tmdbId) {
  const type = mediaType === 'tv' || mediaType === 'series' ? 'tv' : 'movie';
  const idStr = String(tmdbId || "").trim();
  const known = getKnownTitle(idStr);
  if (known && known.imdbId) {
    return known.imdbId;
  }

  const details = await getDetails(type, idStr);
  if (!details) return null;

  if (details.external_ids && details.external_ids.imdb_id) {
    return details.external_ids.imdb_id;
  }
  if (details.imdb_id) {
    return details.imdb_id;
  }
  return null;
}

module.exports = {
  getDetails,
  resolveImdbId,
  registerKnownTitle,
  getKnownTitle,
  _clearTmdbCache: () => cache.clear()
};
