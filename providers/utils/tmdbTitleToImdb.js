// streamx-backend/providers/utils/tmdbTitleToImdb.js
/**
 * Title to IMDb ID resolution via TMDB Search API.
 */
const { getTmdbApiKey } = require('./tmdbKey');

const TMDB_BASE = 'https://api.themoviedb.org/3';

async function tmdbTitleToImdbId(title, year, type = 'movie') {
  if (!title) return null;
  const apiKey = getTmdbApiKey();
  const searchType = type === 'tv' || type === 'series' ? 'tv' : 'movie';
  const query = encodeURIComponent(title);
  let url = `${TMDB_BASE}/search/${searchType}?api_key=${apiKey}&query=${query}`;
  if (year) {
    url += searchType === 'movie' ? `&year=${year}` : `&first_air_date_year=${year}`;
  }

  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data.results || data.results.length === 0) return null;

    const firstResult = data.results[0];
    const detailsUrl = `${TMDB_BASE}/${searchType}/${firstResult.id}?api_key=${apiKey}&append_to_response=external_ids`;
    const detailsRes = await fetch(detailsUrl, { signal: AbortSignal.timeout(8000) });
    if (!detailsRes.ok) return null;
    const detailsData = await detailsRes.json();
    return detailsData.external_ids?.imdb_id || detailsData.imdb_id || null;
  } catch (err) {
    console.warn(`[utils/tmdbTitleToImdb] lookup failed for "${title}" - ${err.message}`);
    return null;
  }
}

module.exports = {
  tmdbTitleToImdbId
};

