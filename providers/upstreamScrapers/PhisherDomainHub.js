// streamx-backend/providers/upstreamScrapers/PhisherDomainHub.js
//
// Centralized Domain Resolver & Dynamic Cache for CloudStream / Phisher Scrapers.
// Replicates the dynamic domain resolution architecture of phisher98's TVVVV repository:
// https://raw.githubusercontent.com/phisher98/TVVVV/refs/heads/main/domains.json

const DOMAINS_URL = "https://raw.githubusercontent.com/phisher98/TVVVV/refs/heads/main/domains.json";
const DOMAIN_CACHE_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours

// Live verified fallback domains (updated 2026-10-30 from phisher98/TVVVV)
const DEFAULT_DOMAINS = {
  moviesdrive: "https://new1.moviesdrive.cyou",
  hdhub4u: "https://new10.hdhub4u.cl",
  "4khdhub": "https://4khdhub.one",
  multimovies: "https://m1.multimovies.courses",
  bollyflix: "https://bollyflix.church",
  uhdmovies: "https://uhdmovies.beauty",
  moviesmod: "https://moviesmod.meme",
  topmovies: "https://moviesleech.club",
  hdmovie2: "https://hdmovie2a.vip",
  vegamovies: "https://new1.vegamovies.lease",
  rogmovies: "https://rogmovies.im",
  luxmovies: "https://luxmovies1.shop",
  movierulzhd: "https://123movies9.run",
  hubcloud: "https://hubcloud.ist",
  xprimehub: "https://xprimehub.pics",
  tamilblasters: "https://www.1tamilblasters.blog",
  telugumv: "https://telugumv.net",
  cinevood: "https://cinevood.loan",
  movies4u: "https://new3.movies4u.garden",
  dudefilms: "https://dudefilms.surf",
};

let cachedDomains = { ...DEFAULT_DOMAINS };
let lastFetchTimestamp = 0;
let pendingFetch = null;

/**
 * Normalizes domain key to lowercase alphanumeric string
 */
function normalizeKey(key) {
  return String(key || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * Fetches latest domains from phisher98's TVVVV repository
 */
async function syncDomains(force = false) {
  const now = Date.now();
  if (!force && lastFetchTimestamp > 0 && now - lastFetchTimestamp < DOMAIN_CACHE_TTL_MS) {
    return cachedDomains;
  }

  if (pendingFetch) return pendingFetch;

  pendingFetch = (async () => {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6000);

      const resp = await fetch(DOMAINS_URL, {
        signal: controller.signal,
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
          Accept: "application/json, text/plain, */*",
        },
      });
      clearTimeout(timer);

      if (resp.ok) {
        const json = await resp.json();
        if (json && typeof json === "object") {
          const updated = { ...DEFAULT_DOMAINS };
          for (const [k, v] of Object.entries(json)) {
            if (typeof v === "string" && v.startsWith("http")) {
              const cleanVal = v.replace(/\/+$/, "");
              updated[k] = cleanVal;
              updated[normalizeKey(k)] = cleanVal;
            }
          }
          cachedDomains = updated;
          lastFetchTimestamp = Date.now();
          console.log(`[PhisherDomainHub] Successfully updated ${Object.keys(json).length} domains from phisher98/TVVVV`);
        }
      }
    } catch (err) {
      console.warn(`[PhisherDomainHub] Remote sync failed (${err.message}); retaining verified defaults`);
    } finally {
      pendingFetch = null;
    }
    return cachedDomains;
  })();

  return pendingFetch;
}

/**
 * Synchronous domain lookup with fallback
 */
function getDomain(providerName) {
  const norm = normalizeKey(providerName);
  return cachedDomains[norm] || cachedDomains[providerName] || DEFAULT_DOMAINS[norm] || DEFAULT_DOMAINS[providerName] || null;
}

/**
 * Asynchronous domain lookup with auto-refresh check
 */
async function resolveDomain(providerName) {
  await syncDomains();
  return getDomain(providerName);
}

/**
 * Gets all current domain mappings
 */
function getAllDomains() {
  return { ...cachedDomains };
}

module.exports = {
  syncDomains,
  getDomain,
  resolveDomain,
  getAllDomains,
  DEFAULT_DOMAINS,
  DOMAINS_URL,
};

