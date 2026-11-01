// streamx-backend/test_extension_system.js
import { extensionRegistry } from "./providers/extensionSystem/ExtensionRegistry.js";
import { EXTENSION_API_VERSION, PlaybackType, StreamFormat } from "./providers/extensionSystem/NormalizedPlaybackSchema.js";

let passed = 0;
let failed = 0;

function ok(label, cond) {
  if (cond) {
    console.log(`  ✅ ${label}`);
    passed++;
  } else {
    console.log(`  ❌ FAIL: ${label}`);
    failed++;
  }
}

console.log("=== Testing StreamX Two-Provider Extension System Contract & Registry ===");

// 1. List registered extensions - EXACTLY TWO
const extensions = extensionRegistry.list();
ok("Registry contains exactly two registered extensions", extensions.length === 2);
ok("Self-Hosted (Nano) provider registered", extensions.some(e => e.id === "self-hosted"));
ok("NXsha provider registered", extensions.some(e => e.id === "nxsha"));

// 2. Direct playback source resolution with real verified media (TMDB 10331)
const directResult = await extensionRegistry.resolvePlaybackWithFallback("self-hosted", "10331", { mediaType: "movie" });
ok("Self-Hosted direct playback resolution succeeds for open media", directResult.success === true);
ok("Direct playbackType is 'direct'", directResult.playbackType === PlaybackType.DIRECT);
ok("Returns real sources array", directResult.data.sources.length > 0);
ok("Source URL is valid MP4", directResult.data.sources[0].url.startsWith("https://"));
ok("Returns subtitle tracks", directResult.data.subtitles.length > 0);
ok("Subtitle format is valid VTT", directResult.data.subtitles[0].src.endsWith(".vtt"));

// 3. Multi-audio HLS source resolution (TMDB 579974)
const hlsResult = await extensionRegistry.resolvePlaybackWithFallback("self-hosted", "579974", { mediaType: "movie" });
ok("HLS resolution succeeds", hlsResult.success === true);
ok("Source format is HLS (.m3u8)", hlsResult.data.sources[0].url.includes(".m3u8"));
ok("Returns multi-audio tracks", hlsResult.data.audioTracks.length >= 2);

// 4. Commercial movie without direct stream returns honest NO_DIRECT_SOURCE
const commercialDirect = await extensionRegistry.resolvePlaybackWithFallback("self-hosted", "999999", { mediaType: "movie" });
ok("Commercial movie direct resolution reports false", commercialDirect.success === false);
ok("Commercial movie reports NO_DIRECT_SOURCE", commercialDirect.data.error === "NO_DIRECT_SOURCE");
ok("Commercial movie provides NXsha embed alternative", commercialDirect.data.availableEmbedProviders.some(p => p.key === "nxsha"));

// 5. NXsha movie embed playback
const nxshaMovie = await extensionRegistry.resolvePlaybackWithFallback("nxsha", "550", { mediaType: "movie" });
ok("NXsha movie embed resolution succeeds", nxshaMovie.success === true);
ok("NXsha playbackType is 'embed'", nxshaMovie.playbackType === PlaybackType.EMBED);
ok("NXsha movie URL contains disable_app_ad=true", nxshaMovie.data.embedUrl.includes("disable_app_ad=true"));
ok("NXsha movie URL contains color=%23EBEAE6", nxshaMovie.data.embedUrl.includes("color=%23EBEAE6"));

// 6. NXsha TV show episode parameters
const tvResult = await extensionRegistry.resolvePlaybackWithFallback("nxsha", "1399", {
  mediaType: "tv",
  season: 2,
  episode: 4,
  lang: "en",
  server: "server1"
});
ok("TV embed resolution succeeds", tvResult.success === true);
ok("TV embed contains season and episode", tvResult.data.embedUrl.includes("/tv/1399/2/4"));
ok("TV embed retains language parameter", tvResult.data.embedUrl.includes("lang=en"));
ok("TV embed retains server parameter", tvResult.data.embedUrl.includes("server=server1"));
ok("TV embed retains disable_app_ad=true", tvResult.data.embedUrl.includes("disable_app_ad=true"));
ok("TV embed retains color=%23EBEAE6", tvResult.data.embedUrl.includes("color=%23EBEAE6"));

// 7. Health checks
const health = await extensionRegistry.runAllHealthChecks();
ok("Health checks run successfully", typeof health === "object");
ok("Self-Hosted health check reported", "self-hosted" in health);
ok("NXsha health is ok", health["nxsha"]?.ok === true);

console.log(`\nResults: ${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
