// streamx-backend/providers/utils/titleMatch.js
/**
 * Title normalization and matching helpers for upstream scrapers.
 */

function normalizeTitle(t) {
  if (!t) return "";
  return t
    .toLowerCase()
    .replace(/[^a-z0-9]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function scoreMatch(target, candidate) {
  const normTarget = normalizeTitle(target);
  const normCand = normalizeTitle(candidate);

  if (normTarget === normCand) return 1.0;
  if (normCand.startsWith(normTarget) || normTarget.startsWith(normCand)) return 0.85;
  if (normCand.includes(normTarget) || normTarget.includes(normCand)) return 0.7;

  // Word overlap
  const targetWords = new Set(normTarget.split(" "));
  const candWords = new Set(normCand.split(" "));
  let common = 0;
  for (const w of targetWords) {
    if (candWords.has(w)) common++;
  }
  const overlap = (2 * common) / (targetWords.size + candWords.size);
  return overlap;
}

function findBestMatch(target, candidates = [], options = {}) {
  const targetTitle = typeof target === "string" ? target : target.title || "";
  const minScore = options.minScore || 0.5;

  let best = null;
  let highestScore = 0;

  for (const candidate of candidates) {
    const candTitle = typeof candidate === "string" ? candidate : candidate.title || "";
    const score = scoreMatch(targetTitle, candTitle);
    if (score > highestScore && score >= minScore) {
      highestScore = score;
      best = candidate;
    }
  }

  return { best, score: highestScore };
}

async function findBestMatchWithRetry(target, variants = [], searchFn, options = {}) {
  const targetTitle = typeof target === "string" ? target : target.title || "";
  const listToTry = variants.length > 0 ? variants : [targetTitle];

  for (const variant of listToTry) {
    try {
      const candidates = await searchFn(variant);
      if (Array.isArray(candidates) && candidates.length > 0) {
        const { best, score } = findBestMatch(targetTitle, candidates, options);
        if (best) {
          return { best, score };
        }
      }
    } catch (e) {
      // try next variant
    }
  }

  return { best: null, score: 0 };
}

module.exports = {
  normalizeTitle,
  findBestMatch,
  findBestMatchWithRetry
};

