// streamx-backend/providers/utils/tmdbKey.js
/**
 * Resolves TMDB API key from environment variables or active defaults.
 */
const DEFAULT_TMDB_API_KEY = "d373c74443391a59dfbbee3f1ec1c110";

function getTmdbApiKey() {
  return process.env.TMDB_API_KEY || DEFAULT_TMDB_API_KEY;
}

module.exports = {
  getTmdbApiKey,
  TMDB_API_KEY: getTmdbApiKey()
};

