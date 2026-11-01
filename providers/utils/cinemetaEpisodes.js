// streamx-backend/providers/utils/cinemetaEpisodes.js
/**
 * Cinemeta series episodes count resolver.
 */

const CINEMETA_BASE = 'https://v3-cinemeta.strem.io';

async function getEpisodesPerSeason(imdbId) {
  if (!imdbId) return {};
  try {
    const res = await fetch(`${CINEMETA_BASE}/meta/series/${imdbId}.json`, {
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) return {};
    const data = await res.json();
    const videos = data?.meta?.videos || [];
    const counts = {};
    for (const v of videos) {
      const s = v.season;
      if (s != null) {
        counts[s] = (counts[s] || 0) + 1;
      }
    }
    return counts;
  } catch (e) {
    return {};
  }
}

module.exports = {
  getEpisodesPerSeason
};

