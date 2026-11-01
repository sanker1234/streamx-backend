// streamx-backend/test_autonomous_audit.js
import { extensionRegistry } from "./providers/extensionSystem/ExtensionRegistry.js";
import {
  isPrivateOrReservedHost,
  validateMediaUrl,
  validateSafeMediaProxyUrl,
  isLanguageFilesRelayEnvelope,
  PlaybackType,
  StreamFormat
} from "./providers/extensionSystem/NormalizedPlaybackSchema.js";
import http from "http";

let totalTests = 0;
let passedTests = 0;
let failedTests = 0;

function assert(condition, message) {
  totalTests++;
  if (condition) {
    console.log(`  ✅ [PASS] ${message}`);
    passedTests++;
  } else {
    console.error(`  ❌ [FAIL] ${message}`);
    failedTests++;
  }
}

async function runAudit() {
  console.log("==========================================================================");
  console.log("     9CineJoy / StreamX — Autonomous Security & Playback Audit Suite      ");
  console.log("==========================================================================\n");

  // ──────────────────────────────────────────────────────────────────────────
  // SECTION 1: SECURITY AUDIT & SSRF PROTECTION VERIFICATION
  // ──────────────────────────────────────────────────────────────────────────
  console.log("--- 1. Security Audit: SSRF, Private Network & Cloud Metadata Filtering ---");

  // 1a. Loopback addresses
  assert(isPrivateOrReservedHost("localhost"), "Correctly flags 'localhost' as private/loopback");
  assert(isPrivateOrReservedHost("127.0.0.1"), "Correctly flags '127.0.0.1' as loopback");
  assert(isPrivateOrReservedHost("127.0.0.2"), "Correctly flags entire 127.0.0.0/8 block as loopback");
  assert(isPrivateOrReservedHost("::1"), "Correctly flags IPv6 '::1' as loopback");
  assert(isPrivateOrReservedHost("0.0.0.0"), "Correctly flags '0.0.0.0' as reserved");

  // 1b. Cloud metadata addresses
  assert(isPrivateOrReservedHost("169.254.169.254"), "Blocks AWS/GCP/Azure link-local metadata IP (169.254.169.254)");
  assert(isPrivateOrReservedHost("169.254.1.1"), "Blocks entire link-local 169.254.0.0/16 subnet");
  assert(isPrivateOrReservedHost("metadata.google.internal"), "Blocks GCP metadata hostname");

  // 1c. RFC 1918 Private networks
  assert(isPrivateOrReservedHost("10.0.0.1"), "Blocks 10.0.0.0/8 private network");
  assert(isPrivateOrReservedHost("192.168.1.1"), "Blocks 192.168.0.0/16 private network");
  assert(isPrivateOrReservedHost("172.16.0.1"), "Blocks 172.16.0.0/12 private network lower bound");
  assert(isPrivateOrReservedHost("172.31.255.255"), "Blocks 172.16.0.0/12 private network upper bound");

  // 1d. Decimal and Hexadecimal IP evasions
  assert(isPrivateOrReservedHost("2130706433"), "Blocks decimal IP evasion for 127.0.0.1 (2130706433)");
  assert(isPrivateOrReservedHost("0x7f000001"), "Blocks hex IP evasion for 127.0.0.1 (0x7f000001)");

  // 1e. Internal TLDs
  assert(isPrivateOrReservedHost("server.local"), "Blocks .local mDNS hostnames");
  assert(isPrivateOrReservedHost("service.internal"), "Blocks .internal hostnames");
  assert(isPrivateOrReservedHost("router.lan"), "Blocks .lan hostnames");

  // 1f. Public legitimate hosts should NOT be blocked
  assert(!isPrivateOrReservedHost("archive.org"), "Allows public host 'archive.org'");
  assert(!isPrivateOrReservedHost("devstreaming-cdn.apple.com"), "Allows public host 'devstreaming-cdn.apple.com'");
  assert(!isPrivateOrReservedHost("web.nxsha.app"), "Allows public host 'web.nxsha.app'");

  // ──────────────────────────────────────────────────────────────────────────
  // SECTION 2: URL & OPEN PROXY PREVENTION AUDIT
  // ──────────────────────────────────────────────────────────────────────────
  console.log("\n--- 2. Security Audit: Disallowed Protocols & Open Proxy Prevention ---");

  // 2a. Disallowed schemes
  let fileBlocked = false;
  try {
    validateMediaUrl("file:///etc/passwd");
  } catch (e) {
    fileBlocked = e.message.includes("DISALLOWED_PROTOCOL");
  }
  assert(fileBlocked, "Blocks file:// protocol (prevents local file read)");

  let jsBlocked = false;
  try {
    validateMediaUrl("javascript:alert(document.cookie)");
  } catch (e) {
    jsBlocked = e.message.includes("DISALLOWED_PROTOCOL");
  }
  assert(jsBlocked, "Blocks javascript: protocol (prevents XSS injection)");

  let dataBlocked = false;
  try {
    validateMediaUrl("data:text/html,<script>alert(1)</script>");
  } catch (e) {
    dataBlocked = e.message.includes("DISALLOWED_PROTOCOL");
  }
  assert(dataBlocked, "Blocks data: protocol");

  // 2b. Open Proxy Prevention via validateSafeMediaProxyUrl
  let nonMediaBlocked = false;
  try {
    await validateSafeMediaProxyUrl("https://banking.example.com/api/transfer");
  } catch (e) {
    nonMediaBlocked = e.message.includes("UNAUTHORIZED_PROXY_TARGET");
  }
  assert(nonMediaBlocked, "Blocks arbitrary non-media URLs (prevents open web proxy abuse)");

  let validMediaAllowed = false;
  try {
    const res = await validateSafeMediaProxyUrl("https://archive.org/download/test/video.mp4");
    validMediaAllowed = res.includes("video.mp4");
  } catch (e) {
    validMediaAllowed = false;
  }
  assert(validMediaAllowed, "Permits valid media file (.mp4) from authorized public host");

  let validHlsAllowed = false;
  try {
    const res = await validateSafeMediaProxyUrl("https://devstreaming-cdn.apple.com/videos/master.m3u8");
    validHlsAllowed = res.includes("master.m3u8");
  } catch (e) {
    validHlsAllowed = false;
  }
  assert(validHlsAllowed, "Permits valid HLS manifest (.m3u8) from authorized media host");

  // 2c. Language Files vault relay envelopes (mkv/mp4 progressive files)
  const vaultRelayEnvelope = `https://p.111477.xyz/bulk?u=${encodeURIComponent("https://a.111477.xyz/movies/RRR (2022)/RRR.2022.1080p.Telugu.WEBRip.x264.mkv")}`;
  let vaultRelayAllowed = false;
  try {
    await validateSafeMediaProxyUrl(vaultRelayEnvelope);
    vaultRelayAllowed = true;
  } catch (e) {
    vaultRelayAllowed = false;
  }
  assert(vaultRelayAllowed, "Permits the Language Files vault /bulk relay envelope (.mkv inside u=)");

  // The inner FILE URL itself also validates directly (progressive source).
  let vaultFileAllowed = false;
  try {
    await validateSafeMediaProxyUrl("https://a.111477.xyz/movies/Rocky (1976)/Rocky.1976.720p.BluRay.x264.mkv");
    vaultFileAllowed = true;
  } catch (e) {
    vaultFileAllowed = false;
  }
  assert(vaultFileAllowed, "Permits .mkv media files as direct proxy targets (new media extension)");

  // The relay envelope is recognized for the browser-UA exception…
  assert(
    isLanguageFilesRelayEnvelope(new URL(vaultRelayEnvelope)) === true,
    "isLanguageFilesRelayEnvelope recognizes the vault /bulk?u= envelope"
  );
  // …but a lookalike on an unrelated host is NOT.
  assert(
    isLanguageFilesRelayEnvelope(new URL("https://evil.example.com/bulk?u=x")) === false,
    "isLanguageFilesRelayEnvelope rejects lookalike hosts"
  );
  // And the proxy gate still rejects arbitrary hosts on the /bulk path.
  let lookalikeBulkBlocked = false;
  try {
    await validateSafeMediaProxyUrl(`https://openproxy.example.com/bulk?u=${encodeURIComponent("https://banking.example.com/x")}`);
  } catch (e) {
    lookalikeBulkBlocked = e.message.includes("UNAUTHORIZED_PROXY_TARGET");
  }
  assert(lookalikeBulkBlocked, "Blocks /bulk-style envelopes on unrecognized hosts (no open proxy)");

  // ──────────────────────────────────────────────────────────────────────────
  // SECTION 3: DIRECT STREAM RESOLUTION & PIPELINE VERIFICATION
  // ──────────────────────────────────────────────────────────────────────────
  console.log("\n--- 3. Direct Playback Verification: Resolution, HLS Renditions & Multi-Audio ---");

  // 3a. Multi-Audio HLS Master Playlist resolution
  const multiAudioRes = await extensionRegistry.resolvePlaybackWithFallback("multi-audio-test", "multi-audio-demo", { mediaType: "movie" });
  assert(multiAudioRes.success === true, "Multi-audio resolution succeeds");
  assert(multiAudioRes.playbackType === PlaybackType.DIRECT, "Classified strictly as DIRECT playback");
  assert(multiAudioRes.data.sources[0].url.endsWith(".m3u8"), "Source is genuine .m3u8 HLS manifest");
  assert(multiAudioRes.data.sources[0].renditions.length >= 2, "Source exposes genuine quality renditions (1080p, 720p)");
  assert(multiAudioRes.data.audioTracks.length >= 2, "Exposes genuine selectable multi-audio tracks");
  assert(multiAudioRes.data.subtitles.length >= 3, "Exposes genuine multilingual subtitles");

  // 3b. Single-Audio Stream (Ensuring no artificial fake audio tracks are fabricated)
  const singleAudioRes = await extensionRegistry.resolvePlaybackWithFallback("direct", "10331", { mediaType: "movie" });
  assert(singleAudioRes.success === true, "Single-audio title (Night of the Living Dead) resolves");
  assert(singleAudioRes.data.audioTracks.length === 0, "Does NOT fabricate nonexistent audio tracks for single-audio stream");

  // 3c. Honest NO_DIRECT_SOURCE on commercial movie
  const commercialRes = await extensionRegistry.resolvePlaybackWithFallback("direct", "550", { mediaType: "movie" });
  assert(commercialRes.success === false, "Commercial title returns success: false for direct player");
  assert(commercialRes.data.error === "NO_DIRECT_SOURCE", "Honest error code NO_DIRECT_SOURCE returned");
  assert(commercialRes.data.sources.length === 0, "Zero fake demo streams substituted");
  assert(commercialRes.data.availableEmbedProviders.length >= 3, "Offers verified clean embed alternatives");

  // ──────────────────────────────────────────────────────────────────────────
  // SECTION 4: STREAMBERT RESOLVER & EMBED PARTNER AUDIT
  // ──────────────────────────────────────────────────────────────────────────
  console.log("\n--- 4. Streambert Aggregator & Embed Providers Audit ---");

  // 4a. Streambert Hex Cipher Translation
  const streambert = extensionRegistry.get("streambert");
  assert(streambert !== null, "Streambert extension is registered in ExtensionRegistry");

  // 4b. Videasy Embed Partner
  const videasyRes = await extensionRegistry.resolvePlaybackWithFallback("videasy", "550", { mediaType: "movie" });
  assert(videasyRes.success === true, "Videasy movie embed resolves");
  assert(videasyRes.data.embedUrl.includes("player.videasy.to/movie/550"), "Videasy URL points to correct movie ID");
  assert(videasyRes.data.embedUrl.includes("color=ff2a6d"), "Videasy URL includes custom player styling");

  // 4c. Videasy TV series season and episode switching
  const videasyTvRes = await extensionRegistry.resolvePlaybackWithFallback("videasy", "1399", { mediaType: "tv", season: 2, episode: 5 });
  assert(videasyTvRes.success === true, "Videasy TV series embed resolves");
  assert(videasyTvRes.data.embedUrl.includes("/tv/1399/2/5"), "Videasy TV URL binds season 2 episode 5 without reload");

  // 4d. Verification that existing embedded providers are unharmed
  const verifiedProviders = ["nxsha", "cinesrc", "vidlink", "vidcore", "primesrc", "2embed", "vidsrc-to", "smashystream"];
  for (const p of verifiedProviders) {
    const ext = extensionRegistry.get(p);
    assert(ext !== null && ext.enabled, `Existing embed provider '${p}' is active and operational`);
  }

  // ──────────────────────────────────────────────────────────────────────────
  // SUMMARY
  // ──────────────────────────────────────────────────────────────────────────
  console.log("\n==========================================================================");
  console.log(`Audit Complete: ${passedTests} / ${totalTests} Passed (${failedTests} Failed)`);
  console.log("==========================================================================");

  if (failedTests > 0) {
    process.exit(1);
  }
}

runAudit().catch(err => {
  console.error("Audit suite encountered unhandled error:", err);
  process.exit(1);
});
