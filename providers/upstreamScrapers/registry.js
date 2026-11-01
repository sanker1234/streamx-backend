// streamx-backend/providers/upstreamScrapers/registry.js
const { config } = require('../utils/config');
const fs = require('fs');
const path = require('path');

// Lazy load cache for providers
const providerCache = new Map();

// Function name mappings for existing providers
const providerFunctionMap = {
  'vixsrc.js': 'getVixsrcStreams',
  'videasy.js': 'getVideasyStreams',
  'vidlink.js': 'getVidlinkStreams',
  'streamflix.js': 'getStreamflixStreams',
  'vaplayer.js': 'getVaplayerStreams',
  'castletv.js': 'getCastletvStreams',
  'dahmermovies.js': 'getDahmermoviesStreams',
  'hdghartv.js': 'getHdghartvStreams',
  'onetouchtv.js': 'getOnetouchtvStreams',
  'zxcstreams.js': 'getZxcstreamsStreams',
  '4khdhub.js': 'get4KHDHubStreams',
  'nuvio_uhdmovies.js': 'getStreams',
  'nuvio_hdhub4u.js': 'getStreams',
  'nuvio_moviesdrive.js': 'getStreams',
  'nuvio_moviesmod.js': 'getStreams',
  'nuvio_xprime.js': 'getStreams',
  'nuvio_4khdhub.js': 'getStreams',
};

// Priority rank for fast direct stream resolution (CloudStream / Phisher Providers)
const providerPriority = [
  'nuvio_uhdmovies',
  'nuvio_hdhub4u',
  'nuvio_moviesdrive',
  'nuvio_moviesmod',
  '4khdhub',
  'dahmermovies',
  'castletv',
  'onetouchtv',
  'nuvio_xprime',
  'nuvio_4khdhub',
  'vixsrc',
  'videasy',
  'vidlink',
  'vaplayer',
  'zxcstreams',
  'hdghartv',
];

// Stats for debug endpoint
let lastCookieStats = { selected: null, index: null, total: 0, remainingMB: null, timestamp: null };

async function getEffectiveCookies() {
  return Array.isArray(config.febboxCookies) ? config.febboxCookies : [];
}

// Get all provider files present in the folder
function getProviderFiles() {
  const providersDir = path.join(__dirname);
  return fs.readdirSync(providersDir)
    .filter(file => file.endsWith('.js') && file !== 'registry.js' && providerFunctionMap[file])
    .map(file => ({
      name: path.parse(file).name.toLowerCase(),
      file: file,
      functionName: providerFunctionMap[file]
    }));
}

// Load a provider module safely
function loadProvider(providerFile) {
  if (!providerCache.has(providerFile)) {
    try {
      providerCache.set(providerFile, require(path.join(__dirname, providerFile)));
    } catch (e) {
      console.warn(`[upstreamScrapers/registry] Notice: Provider ${providerFile} unavailable (${e.message})`);
      providerCache.set(providerFile, null);
      return null;
    }
  }
  return providerCache.get(providerFile);
}

// Create fetch function for a provider
function createFetchFunction(providerInfo) {
  return async function(ctx) {
    const module = loadProvider(providerInfo.file);
    if (!module) return [];

    const funcName = providerInfo.functionName;
    if (!module[funcName]) {
      console.warn(`[upstreamScrapers/registry] Provider ${providerInfo.name} does not export ${funcName}`);
      return [];
    }

    try {
      const mediaType = ctx.type === 'movie' || ctx.mediaType === 'movie' ? 'movie' : 'tv';
      const tmdbId = ctx.tmdbId || ctx.id;
      const season = ctx.season ? Number(ctx.season) : null;
      const episode = ctx.episode ? Number(ctx.episode) : null;
      const title = ctx.title || null;
      const year = ctx.year || null;
      const lang = ctx.lang || null;

      const t0 = Date.now();

      let result;
      // Scrapers accept (tmdbId, mediaType, seasonNum, episodeNum, title, year, lang)
      result = await module[funcName](tmdbId, mediaType, season, episode, title, year, lang);

      const durationMs = Date.now() - t0;
      console.log(`[upstreamScrapers/registry] ${providerInfo.name} fetch duration ${durationMs}ms (found: ${Array.isArray(result) ? result.length : 0})`);

      if (!Array.isArray(result)) return [];

      // Add provider name if not present
      return result.map(s => ({
        ...s,
        provider: s.provider || providerInfo.name
      }));

    } catch (e) {
      console.warn(`[upstreamScrapers/registry] ${providerInfo.name} fetch error:`, e.message);
      return [];
    }
  };
}

// Initialize providers
const providerFiles = getProviderFiles();
const providers = [];

for (const providerInfo of providerFiles) {
  providers.push({
    name: providerInfo.name,
    fetch: createFetchFunction(providerInfo)
  });
}

function isProviderEnabled(name) {
  const flag = `enable${name.charAt(0).toUpperCase() + name.slice(1)}Provider`;
  return config[flag] !== false;
}

function listProviders() {
  return providers.map(p => ({
    name: p.name,
    enabled: isProviderEnabled(p.name)
  }));
}

function getProvider(name) {
  const p = providers.find(p => p.name === name.toLowerCase());
  if (!p) return null;
  return { ...p, enabled: isProviderEnabled(p.name) };
}

function getCookieStats() {
  return lastCookieStats;
}

// In-memory fast cache for resolved streams to eliminate reload latency
const scraperStreamCache = new Map();
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes

function isPreviewOrSampleStream(s) {
  if (!s || !s.url) return true;
  const url = String(s.url);
  const title = String(s.title || s.name || '');
  if (/(?:_preview|preview_|\/preview|sample|trailer|teaser|index_preview)/i.test(url)) return true;
  if (/(?:preview\b|sample\b|trailer\b|teaser\b)/i.test(title)) return true;
  return false;
}

/**
 * Execute scrapers in prioritized parallel batches with fast-return and memory caching.
 */
async function runAllScrapers(ctx, options = {}) {
  const cacheKey = `${ctx.type || ctx.mediaType || 'movie'}_${ctx.id || ctx.tmdbId}_${ctx.season || 0}_${ctx.episode || 0}_${ctx.lang || ''}`;
  const now = Date.now();

  if (!options.forceRefresh && scraperStreamCache.has(cacheKey)) {
    const cached = scraperStreamCache.get(cacheKey);
    if (now - cached.timestamp < CACHE_TTL_MS && Array.isArray(cached.streams) && cached.streams.length > 0) {
      console.log(`[upstreamScrapers/registry] Cache HIT for ${cacheKey} (${cached.streams.length} stream(s))`);
      return cached.streams;
    }
  }

  const enabledProviders = providers
    .filter(p => isProviderEnabled(p.name))
    .sort((a, b) => {
      const rankA = providerPriority.indexOf(a.name);
      const rankB = providerPriority.indexOf(b.name);
      return (rankA === -1 ? 99 : rankA) - (rankB === -1 ? 99 : rankB);
    });

  const preferredProvider = options.preferredProvider
    ? String(options.preferredProvider).toLowerCase()
    : null;

  if (preferredProvider) {
    const single = getProvider(preferredProvider);
    if (single && single.fetch) {
      const singleStreams = await single.fetch(ctx);
      const clean = (Array.isArray(singleStreams) ? singleStreams : []).filter(s => !isPreviewOrSampleStream(s));
      if (clean.length > 0) {
        scraperStreamCache.set(cacheKey, { timestamp: now, streams: clean });
      }
      return clean;
    }
  }

  // Parallel Batch 1: Primary Indian / CloudStream Scrapers (fast concurrent execution)
  const topTierNames = new Set([
    'nuvio_uhdmovies',
    'nuvio_hdhub4u',
    'nuvio_moviesdrive',
    'nuvio_moviesmod',
    '4khdhub',
    'dahmermovies',
    'castletv'
  ]);

  const batch1 = enabledProviders.filter(p => topTierNames.has(p.name));
  const batch2 = enabledProviders.filter(p => !topTierNames.has(p.name) && p.name !== 'streamflix');

  const allStreams = [];
  const seenUrls = new Set();

  function addCleanStreams(streams) {
    if (!Array.isArray(streams)) return;
    for (const s of streams) {
      if (!s || !s.url || seenUrls.has(s.url)) continue;
      if (/streamflixserver\.site|localhost:9999/i.test(s.url)) continue;
      if (isPreviewOrSampleStream(s)) {
        console.log(`[upstreamScrapers/registry] Filtered out sample/preview stream: ${s.url}`);
        continue;
      }
      seenUrls.add(s.url);
      allStreams.push(s);
    }
  }

  // Run Batch 1 in parallel with bounded timeout (max 4.5s per scraper)
  const batch1Promises = batch1.map(p =>
    Promise.race([
      p.fetch(ctx),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Scraper timeout')), 4500))
    ])
      .then(streams => ({ name: p.name, streams }))
      .catch(err => {
        console.warn(`[upstreamScrapers/registry] Parallel fetch in ${p.name}: ${err.message}`);
        return { name: p.name, streams: [] };
      })
  );

  const batch1Results = await Promise.allSettled(batch1Promises);
  for (const res of batch1Results) {
    if (res.status === 'fulfilled' && res.value && Array.isArray(res.value.streams)) {
      addCleanStreams(res.value.streams);
    }
  }

  // If Batch 1 already discovered good streams, return immediately
  if (allStreams.length >= 3) {
    console.log(`[upstreamScrapers/registry] Fast resolution satisfied via Batch 1 (${allStreams.length} streams)`);
    scraperStreamCache.set(cacheKey, { timestamp: now, streams: allStreams });
    return allStreams;
  }

  // Batch 2: Secondary scrapers in parallel
  if (batch2.length > 0) {
    const batch2Promises = batch2.map(p =>
      Promise.race([
        p.fetch(ctx),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Scraper timeout')), 3500))
      ])
        .then(streams => ({ name: p.name, streams }))
        .catch(err => ({ name: p.name, streams: [] }))
    );

    const batch2Results = await Promise.allSettled(batch2Promises);
    for (const res of batch2Results) {
      if (res.status === 'fulfilled' && res.value && Array.isArray(res.value.streams)) {
        addCleanStreams(res.value.streams);
      }
    }
  }

  if (allStreams.length > 0) {
    scraperStreamCache.set(cacheKey, { timestamp: now, streams: allStreams });
  }

  return allStreams;
}

module.exports = {
  listProviders,
  getProvider,
  getCookieStats,
  runAllScrapers,
  providers
};
