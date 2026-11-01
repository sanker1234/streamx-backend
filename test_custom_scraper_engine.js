// streamx-backend/test_custom_scraper_engine.js
//
// Regression suite for providers/streamEngine/CustomScraperEngine.js —
// CineJoy Custom Scraper Engine with upstream scrapers integration.
// Upstream calls are injected via _setCustomScraperOverride; deterministic, zero network in CI.

import { extensionRegistry } from "./providers/extensionSystem/ExtensionRegistry.js";
import {
  CustomScraperEngineResolver,
  _setCustomScraperOverride,
  _resetCustomScraperOverride,
} from "./providers/streamEngine/CustomScraperEngine.js";
import {
  PlaybackType,
  StreamFormat,
} from "./providers/extensionSystem/NormalizedPlaybackSchema.js";

let passed = 0;
let failed = 0;
const failures = [];

function ok(label, condition) {
  if (condition) {
    passed++;
    console.log(`  ✅ PASS: ${label}`);
  } else {
    failed++;
    failures.push(label);
    console.log(`  ❌ FAIL: ${label}`);
  }
}

async function scenario(name, fn) {
  console.log(`\n--- ${name} ---`);
  _resetCustomScraperOverride();
  try {
    await fn();
  } catch (err) {
    failed++;
    failures.push(`${name} (suite crashed: ${err.message})`);
    console.log(`  ❌ SUITE CRASH: ${err.message}`);
  }
  _resetCustomScraperOverride();
}

console.log("==========================================================================");
console.log("   CineJoy / StreamX — Custom Scraper Engine Verification Suite           ");
console.log("==========================================================================");

// ── 1. Registry & Contract Verification ───────────────────────────────────
await scenario("1. Registration & Capability Contract", async () => {
  const ext = extensionRegistry.get("custom-scraper");
  ok("custom-scraper is registered in extensionRegistry", Boolean(ext));
  ok("custom-scraper is enabled", ext && ext.enabled === true);
  ok("name matches Custom Scraper Engine", ext && ext.name.includes("Custom Scraper"));
  ok("supports movie content type", ext && ext.supportedTypes.includes("movie"));
  ok("supports tv content type", ext && ext.supportedTypes.includes("tv"));

  // Check aliases
  ok("resolves via alias 'custom'", extensionRegistry.get("custom") === ext);
  ok("resolves via alias 'scraper'", extensionRegistry.get("scraper") === ext);
  ok("resolves via alias 'upstream-scraper'", extensionRegistry.get("upstream-scraper") === ext);
});

// ── 2. Movie Resolution & Direct Normalization ────────────────────────────
await scenario("2. Valid Movie (TMDB 550 Fight Club) Direct Stream Resolution", async () => {
  const engine = new CustomScraperEngineResolver();

  _setCustomScraperOverride(async (ctx) => {
    ok("Override received correct movie TMDB ID", ctx.tmdbId === "550");
    ok("Override received correct mediaType", ctx.mediaType === "movie");
    return [
      {
        name: "VixSrc - 1080p",
        title: "VixSrc · 1080p",
        url: "https://vixsrc.to/playlist/master.m3u8?token=tok123&expires=9999999999&h=1",
        quality: "1080p",
        type: "hls",
        provider: "VixSrc",
        headers: {
          Referer: "https://vixsrc.to/",
          Origin: "https://vixsrc.to",
          "User-Agent": "Mozilla/5.0 TestAgent",
        },
      },
      {
        name: "Videasy CDN - 720p",
        title: "Videasy CDN · 720p",
        url: "https://api.speedracelight.com/cdn/stream-720.mp4",
        quality: "720p",
        type: "mp4",
        provider: "Videasy",
        headers: {
          Referer: "https://player.videasy.net/",
          Origin: "https://player.videasy.net",
        },
      },
    ];
  });

  const res = await engine.resolveSources("550", { mediaType: "movie", title: "Fight Club" });
  ok("Resolution reports success", res.success === true);
  ok("PlaybackType is DIRECT", res.playbackType === PlaybackType.DIRECT);
  ok("Provider is custom-scraper", res.provider === "custom-scraper");
  ok("Sources array contains 2 streams", res.sources.length === 2);

  const hlsSource = res.sources[0];
  ok("First source format is HLS", hlsSource.type === StreamFormat.HLS);
  ok("First source has quality 1080p", hlsSource.quality === "1080p");
  ok("First source flags requiresProxy: true", hlsSource.requiresProxy === true);
  ok("First source carries upstream headers", Boolean(hlsSource.headers.Referer));

  const mp4Source = res.sources[1];
  ok("Second source format is MP4", mp4Source.type === StreamFormat.MP4);
  ok("Second source has quality 720p", mp4Source.quality === "720p");
});

// ── 3. TV Episode Identity Verification ───────────────────────────────────
await scenario("3. TV Series Episode Resolution & Strict Identity Echo", async () => {
  const engine = new CustomScraperEngineResolver();

  _setCustomScraperOverride(async (ctx) => {
    ok("Override received correct TV TMDB ID", ctx.tmdbId === "1396");
    ok("Override received Season 1", ctx.season === 1);
    ok("Override received Episode 4", ctx.episode === 4);
    return [
      {
        name: "Vidlink - 1080p",
        title: "Vidlink · 1080p",
        url: "https://vidlink.pro/stream/tv/s1e4-1080.m3u8",
        quality: "1080p",
        provider: "Vidlink",
        headers: { Referer: "https://vidlink.pro" },
      },
    ];
  });

  const res = await engine.resolveSources("1396", {
    mediaType: "tv",
    title: "Breaking Bad",
    season: 1,
    episode: 4,
  });

  ok("TV resolution succeeds", res.success === true);
  ok("Echoes TV media type", res.media.type === "tv");
  ok("Echoes exact Season 1", res.media.season === 1);
  ok("Echoes exact Episode 4", res.media.episode === 4);
  ok("Sources array is populated", res.sources.length === 1);
});

// ── 4. Parameter Validation & Error Gates ─────────────────────────────────
await scenario("4. Parameter Validation Gates", async () => {
  const engine = new CustomScraperEngineResolver();

  // 4a. Missing ID
  let missingIdFailed = false;
  try {
    await engine.resolveSources("", { mediaType: "movie" });
  } catch (err) {
    missingIdFailed = err.code === "INVALID_PARAMETERS";
  }
  ok("Missing TMDB ID triggers INVALID_PARAMETERS", missingIdFailed);

  // 4b. TV missing season/episode
  let missingEpFailed = false;
  try {
    await engine.resolveSources("1396", { mediaType: "tv" });
  } catch (err) {
    missingEpFailed = err.code === "INVALID_PARAMETERS";
  }
  ok("TV without season/episode triggers INVALID_PARAMETERS", missingEpFailed);

  // 4c. TV invalid season/episode (negative/zero)
  let invalidEpFailed = false;
  try {
    await engine.resolveSources("1396", { mediaType: "tv", season: 0, episode: -1 });
  } catch (err) {
    invalidEpFailed = err.code === "INVALID_PARAMETERS";
  }
  ok("TV with non-positive season/episode triggers INVALID_PARAMETERS", invalidEpFailed);

  // 4d. Unsupported media type (anime/manga)
  let unsupportedTypeFailed = false;
  try {
    await engine.resolveSources("12345", { mediaType: "anime" });
  } catch (err) {
    unsupportedTypeFailed = err.code === "UNSUPPORTED_MEDIA_TYPE";
  }
  ok("Unsupported media type 'anime' triggers UNSUPPORTED_MEDIA_TYPE", unsupportedTypeFailed);
});

// ── 5. Honest NO_DIRECT_SOURCE Failure Shape ──────────────────────────────
await scenario("5. Honest NO_DIRECT_SOURCE on Upstream Miss", async () => {
  const engine = new CustomScraperEngineResolver();

  _setCustomScraperOverride(async () => []); // empty result

  const res = await engine.resolveSources("999999", { mediaType: "movie", title: "Nonexistent Title" });
  ok("Reports success: false", res.success === false);
  ok("Error code is NO_DIRECT_SOURCE", res.error === "NO_DIRECT_SOURCE");
  ok("Sources array is empty (zero fake streams)", res.sources.length === 0);
  ok("Embed provider alternatives provided", res.availableEmbedProviders.length >= 4);
  ok("Alternative contains nxsha (Moobies)", res.availableEmbedProviders.some((p) => p.key === "nxsha"));
  ok("Alternative contains cinesrc", res.availableEmbedProviders.some((p) => p.key === "cinesrc"));
});

// ── 6. Subtitles & Audio Tracks Normalization ─────────────────────────────
await scenario("6. Subtitles and Audio Tracks Normalization", async () => {
  const engine = new CustomScraperEngineResolver();

  _setCustomScraperOverride(async () => ({
    sources: [
      {
        url: "https://vixsrc.to/stream/master.m3u8",
        quality: "1080p",
        provider: "VixSrc",
        headers: { Referer: "https://vixsrc.to" },
      },
    ],
    subtitles: [
      { url: "https://vixsrc.to/subs/en.vtt", label: "English", language: "en", format: "vtt" },
      { url: "https://vixsrc.to/subs/es.vtt", label: "Spanish", language: "es", format: "vtt" },
    ],
    audioTracks: [
      { name: "English (Original)", language: "en" },
      { name: "Hindi (Dubbed)", language: "hi" },
    ],
  }));

  const res = await engine.resolveSources("550", { mediaType: "movie", title: "Fight Club" });
  ok("Resolution succeeds with rich tracks", res.success === true);
  ok("Subtitles parsed (count 2)", res.subtitles.length === 2);
  ok("English subtitle exists", res.subtitles.some((s) => s.label === "English" && (s.srclang === "en" || s.language === "en")));
  ok("Spanish subtitle exists", res.subtitles.some((s) => s.label === "Spanish" && (s.srclang === "es" || s.language === "es")));
  ok("Audio tracks parsed (count 2)", res.audioTracks.length === 2);
  ok("Contains English audio track", res.audioTracks.some((a) => a.language === "en"));
  ok("Contains Hindi audio track", res.audioTracks.some((a) => a.language === "hi"));
});

// ── 7. Fallback Chain Integration in ExtensionRegistry ────────────────────
await scenario("7. ExtensionRegistry Resolution & Fallback Integration", async () => {
  // Direct preferred resolution via extensionRegistry
  _setCustomScraperOverride(async () => [
    {
      url: "https://streamdata.vaplayer.ru/stream/master.m3u8",
      quality: "1080p",
      provider: "VaPlayer",
      headers: { Referer: "https://nextgencloudfabric.com/" },
    },
  ]);

  const directRes = await extensionRegistry.resolvePlaybackWithFallback("custom-scraper", "550", {
    mediaType: "movie",
    title: "Fight Club",
  });

  ok("Registry resolves via custom-scraper", directRes.success === true);
  ok("PlaybackType is DIRECT", directRes.playbackType === PlaybackType.DIRECT);
  ok("Authoritative provider is custom-scraper", directRes.providerId === "custom-scraper");
  ok("Data contains direct sources", directRes.data.sources.length > 0);
  ok("Data source URL is direct stream", directRes.data.sources[0].url.includes("vaplayer.ru"));
});

// ── 8. Health Check Verification ──────────────────────────────────────────
await scenario("8. Health Check Probe", async () => {
  const engine = new CustomScraperEngineResolver();
  const health = await engine.checkHealth();
  ok("Health check reports boolean status", typeof health.ok === "boolean");
  ok("Health check reports latency", typeof health.latencyMs === "number");
  ok("Health check message is informative", typeof health.message === "string" && health.message.length > 0);
});

// ── 9. Regional Title & Multi-Audio Stream Resolution (Devara / RRR) ─────
await scenario("9. Regional Title & Multi-Audio Stream Resolution (Devara / RRR)", async () => {
  const engine = new CustomScraperEngineResolver();

  _setCustomScraperOverride(async (ctx) => {
    ok("Override received regional title", ctx.options.title === "Devara: Part 1");
    ok("Override received release year", ctx.options.year === "2024");
    return [
      {
        url: "https://vixsrc.to/stream/devara-telugu.m3u8",
        quality: "1080p",
        title: "Devara Part 1 [Telugu (Original)] 1080p",
        language: "Telugu",
        provider: "CustomScraper"
      },
      {
        url: "https://vixsrc.to/stream/devara-hindi.m3u8",
        quality: "1080p",
        title: "Devara Part 1 [Hindi Dub] 1080p",
        language: "Hindi",
        provider: "CustomScraper"
      },
      {
        url: "https://vixsrc.to/stream/devara-tamil.m3u8",
        quality: "1080p",
        title: "Devara Part 1 [Tamil Dub] 1080p",
        language: "Tamil",
        provider: "CustomScraper"
      }
    ];
  });

  const res = await engine.resolveSources("811941", {
    mediaType: "movie",
    title: "Devara: Part 1",
    year: "2024"
  });

  ok("Regional resolution reports success: true", res.success === true);
  ok("Sources count is 3", res.sources.length === 3);
  ok("First source language is Telugu", res.sources[0].language === "Telugu");
  ok("Second source language is Hindi", res.sources[1].language === "Hindi");
  ok("Third source language is Tamil", res.sources[2].language === "Tamil");
  ok("Multi-audio tracks generated", res.audioTracks.length === 3);
  ok("Audio track 1 is Telugu", res.audioTracks[0].label.includes("Telugu"));
  ok("Audio track 2 is Hindi", res.audioTracks[1].label.includes("Hindi"));
  ok("Audio track 3 is Tamil", res.audioTracks[2].label.includes("Tamil"));
  ok("supportsAudioSelection is true", res.capabilities.supportsAudioSelection === true);
});

console.log(`\n==========================================================================`);
console.log(`Custom Scraper Engine Test Matrix: ${passed} Passed, ${failed} Failed`);
console.log(`==========================================================================`);

if (failed > 0) {
  console.error("FAILURES:");
  failures.forEach((f) => console.error(`  - ${f}`));
  process.exit(1);
} else {
  process.exit(0);
}
