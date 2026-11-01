// streamx-backend/test_vaultremux_service.js
//
// Regression suite for providers/streamEngine/VaultRemuxService.js (the Vault
// HLS Remux service) and its LanguageFilesStreamEngine integration. ffmpeg is
// PROBED, not assumed: when ffmpeg is missing, only the pure-logic cases run
// and the session E2E is skipped with a clear marker (deterministic CI).
// A local mock relay replaces the worker relay; the real vault/CF is never
// contacted (no network beyond 127.0.0.1).

import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  isSurroundAudioFile,
  declaresBrowserAudio,
  isAllowedVaultFileUrl,
  mintVaultRemuxUrl,
  vaultRemuxMintable,
  buildVaultRelayUrl,
  buildRemuxHeaderArgs,
  resolveRemuxInputUrl,
  hasMintedLinks,
  _resetMintedLinksCache,
  ensureRemuxSession,
  readSessionPlaylist,
  readRenditionPlaylist,
  buildMasterPlaylist,
  probeInputStreams,
  audioTrackName,
  maxAudioTracks,
  openSessionFile,
  getSession,
  sessionIsLive,
  shutdownAllRemuxSessions,
  _resetFfmpegCache,
} from "./providers/streamEngine/VaultRemuxService.js";

let passed = 0;
let failed = 0;
const failures = [];

function ok(condition, label) {
  if (condition) {
    passed++;
    console.log(`  ✅ PASS: ${label}`);
  } else {
    failed++;
    failures.push(label);
    console.log(`  ❌ FAIL: ${label}`);
  }
}

function section(name) {
  console.log(`\n── ${name} ──`);
}

// ── ffmpeg presence probe (same command the service uses) ───────────────────
const ffmpegPresent = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;

// ════════════════════════════════════════════════════════════════════════════
section("Audio classification (Chromium cannot decode AC-3/E-AC-3 — probe-verified)");
// ── Real vault filenames (RRR listing, probe-verified 2026-10-29) ───────────
ok(isSurroundAudioFile("RRR.2022.2160p.Hindi.WEB-DL.H.264.SDR.DDP5.1-NbT.mkv") === true,
  "DDP5.1 (Hindi 2160p) classified as surround");
ok(isSurroundAudioFile("RRR.2022.1080p.Telugu.WEBRip.DDP5.1.Atmos.x264-SMURF.mkv") === true,
  "DDP5.1.Atmos (Telugu) classified as surround");
ok(isSurroundAudioFile("RRR.Rise.Roar.Revolt.2022.IMAX.UHD.BluRay.1080p.Multi.DD.Atmos.5.1.HDR10.x265-SM737.mkv") === true,
  "DD.Atmos.5.1 (Multi) classified as surround");
ok(isSurroundAudioFile("RRR.2022.1080p.AV1.DDP.Atmos.mkv") === true, "AV1 + DDP.Atmos classified as surround");
ok(isSurroundAudioFile("Movie.2023.1080p.DTS-HD.MA.x264.mkv") === true, "DTS-HD.MA classified as surround");
ok(isSurroundAudioFile("Movie.2023.1080p.TrueHD.Atmos.mkv") === true, "TrueHD.Atmos classified as surround");
ok(isSurroundAudioFile("Show.2024.1080p.WEB-DL.AAC.5.1.H.264.mp4") === false, "AAC 5.1 NOT classified as surround");
ok(isSurroundAudioFile("Show.2024.1080p.WEB-DL.AAC2.0.H.264.mp4") === false, "AAC2.0 NOT classified as surround");
ok(isSurroundAudioFile("Movie.2023.1080p.x264.Opus.mkv") === false, "Opus NOT classified as surround");
ok(isSurroundAudioFile("") === false, "empty filename → false (no fabrication)");
ok(isSurroundAudioFile("Hyderabad.Termin.2023.mkv") === false, "'termine' substring must NOT match (AC3/DTS token safety)");

ok(declaresBrowserAudio("Show.2024.1080p.WEB-DL.AAC.5.1.H.264.mp4") === true, "declaresBrowserAudio detects AAC");
ok(declaresBrowserAudio("Movie.2023.Opus.WebM.webm") === true, "declaresBrowserAudio detects Opus");
ok(declaresBrowserAudio("RRR.2022.2160p.Hindi.WEB-DL.H.264.SDR.DDP5.1-NbT.mkv") === false, "DDP file declares no browser audio");

// ════════════════════════════════════════════════════════════════════════════
section("SSRF / host guard");
ok(isAllowedVaultFileUrl("https://a.111477.xyz/movies/RRR (2022)/file.mkv") === true, "vault host URL allowed");
ok(isAllowedVaultFileUrl("https://evil.example.com/movies/file.mkv") === false, "foreign host rejected");
ok(isAllowedVaultFileUrl("ftp://a.111477.xyz/file.mkv") === false, "non-http(s) scheme rejected");
ok(isAllowedVaultFileUrl("not a url") === false, "garbage rejected");

// ════════════════════════════════════════════════════════════════════════════
section("URL minting");
const prevBaseUrl = process.env.STREAMX_PUBLIC_BASE_URL;
process.env.STREAMX_PUBLIC_BASE_URL = "http://127.0.0.1:3000";
const minted = mintVaultRemuxUrl("/movies/RRR (2022)/RRR.2022.2160p.Hindi.WEB-DL.H.264.SDR.DDP5.1-NbT.mkv", { startSec: 0 });
ok(minted.startsWith("http://127.0.0.1:3000/api/extensions/vault-hls/master.m3u8?file="), "minted URL targets vault-hls master route");
ok(minted.includes("t=0"), "start 0 echoed as t=0");
ok(decodeURIComponent(minted).includes("https://a.111477.xyz/movies/RRR (2022)/"), "vault path preserved (host-prefixed)");
const mintedSeek = mintVaultRemuxUrl("https://a.111477.xyz/movies/x.mkv", { startSec: 125.7 });
ok(mintedSeek.includes("t=125"), "seek seconds floor-ed into t");
ok(!mintedSeek.includes(".7"), "fractional seconds not leaked");
process.env.STREAMX_PUBLIC_BASE_URL = prevBaseUrl;

// ════════════════════════════════════════════════════════════════════════════
section("Mint gating (honest availability)");
_resetFfmpegCache();
const prevWorker = process.env.STREAMX_VAULT_WORKER_RELAY;
const prevForce = process.env.STREAMX_VAULT_REMUX_FORCE;
delete process.env.STREAMX_VAULT_WORKER_RELAY;
delete process.env.STREAMX_VAULT_REMUX_FORCE;
ok(vaultRemuxMintable() === false, "no worker relay + no force → NOT mintable (vanilla relay CF-blocks server-side)");
process.env.STREAMX_VAULT_WORKER_RELAY = "https://user-worker.example.workers.dev";
ok(vaultRemuxMintable() === ffmpegPresent, "worker relay set → mintable iff ffmpeg present");
process.env.STREAMX_VAULT_REMUX_FORCE = "1";
process.env.STREAMX_VAULT_WORKER_RELAY = "";
ok(vaultRemuxMintable() === ffmpegPresent, "force=1 → mintable iff ffmpeg present (local mock testing)");
ok(buildVaultRelayUrl("https://a.111477.xyz/x.mkv") === "https://p.111477.xyz/bulk?u=" + encodeURIComponent("https://a.111477.xyz/x.mkv"),
  "vanilla relay mint unchanged");
process.env.STREAMX_VAULT_WORKER_RELAY = "http://mock.local";
ok(buildVaultRelayUrl("https://a.111477.xyz/x.mkv").startsWith("http://mock.local/relay?u="), "worker relay mint used when configured");
process.env.STREAMX_VAULT_REMUX = "0";
ok(vaultRemuxMintable() === false, "STREAMX_VAULT_REMUX=0 hard-disables minting");
delete process.env.STREAMX_VAULT_REMUX;
process.env.STREAMX_VAULT_WORKER_RELAY = prevWorker || "";
if (!prevWorker) delete process.env.STREAMX_VAULT_WORKER_RELAY;
if (!prevForce) delete process.env.STREAMX_VAULT_REMUX_FORCE; else process.env.STREAMX_VAULT_REMUX_FORCE = prevForce;

// ════════════════════════════════════════════════════════════════════════════
section("CF clearance header passthrough (borrowed browser clearance, IP-bound)");
_resetFfmpegCache();
{
  const prevClearance = process.env.STREAMX_VAULT_CF_CLEARANCE;
  const prevUa = process.env.STREAMX_VAULT_CF_UA;
  delete process.env.STREAMX_VAULT_CF_CLEARANCE;
  delete process.env.STREAMX_VAULT_CF_UA;

  let args = buildRemuxHeaderArgs({});
  let flat = args.join(" ");
  ok(args[0] === "-headers" && flat.includes("User-Agent: Mozilla/5.0"), "no clearance env → default UA only");
  ok(!flat.includes("Cookie:"), "no clearance env → no Cookie header");

  process.env.STREAMX_VAULT_CF_CLEARANCE = "testcookie123.abc";
  args = buildRemuxHeaderArgs({});
  flat = args.join(" ");
  ok(flat.includes("Cookie: cf_clearance=testcookie123.abc"), "clearance env → Cookie header injected");
  ok(flat.includes("User-Agent: Mozilla/5.0"), "clearance env without UA env → default UA kept");

  process.env.STREAMX_VAULT_CF_UA = "Mozilla/5.0 (Macintosh) TestBrowser/1.0";
  args = buildRemuxHeaderArgs({});
  flat = args.join(" ");
  ok(flat.includes("User-Agent: Mozilla/5.0 (Macintosh) TestBrowser/1.0"), "UA env overrides default UA (cookie+UA must match solver)");
  ok(args[1].endsWith("\r\n"), "header blob is CRLF-terminated as ffmpeg requires");

  // caller headers: custom headers pass through; Cookie/UA collisions dropped
  args = buildRemuxHeaderArgs({ Referer: "https://a.111477.xyz/", Cookie: "evil=1", "User-Agent": "spoof" });
  flat = args.join(" ");
  ok(flat.includes("Referer: https://a.111477.xyz/"), "caller headers (Referer) preserved");
  ok(!flat.includes("evil=1") && !flat.includes("spoof"), "caller Cookie/UA dropped (env is authoritative)");

  if (prevClearance === undefined) delete process.env.STREAMX_VAULT_CF_CLEARANCE; else process.env.STREAMX_VAULT_CF_CLEARANCE = prevClearance;
  if (prevUa === undefined) delete process.env.STREAMX_VAULT_CF_UA; else process.env.STREAMX_VAULT_CF_UA = prevUa;
}

// ════════════════════════════════════════════════════════════════════════════
section("Minted-link map (vault's own wget/curl delivery edges as remux input)");
_resetMintedLinksCache();
{
  const prevMap = process.env.STREAMX_VAULT_MINTED_LINKS_FILE;
  const os = await import("node:os");
  const pathMod = await import("node:path");
  const mapPath = pathMod.join(os.tmpdir(), `vaultremux-map-${Date.now()}.json`);
  await fs.writeFile(mapPath, JSON.stringify({
    "https://a.111477.xyz/movies/T (2024)/a.mkv": "https://edge.workers.dev/d/abc/a.mkv",
  }));
  process.env.STREAMX_VAULT_MINTED_LINKS_FILE = mapPath;
  _resetMintedLinksCache();
  ok(hasMintedLinks() === true, "map file present → hasMintedLinks true");
  ok(resolveRemuxInputUrl("https://a.111477.xyz/movies/T (2024)/a.mkv") === "https://edge.workers.dev/d/abc/a.mkv",
    "mapped file URL → minted delivery link");
  ok(resolveRemuxInputUrl("https://a.111477.xyz/movies/Other/b.mkv").startsWith("https://p.111477.xyz/bulk?u="),
    "unmapped file URL → vanilla relay (honest fallback)");
  ok(resolveRemuxInputUrl("") === "https://p.111477.xyz/bulk?u=", "empty input → vanilla relay, no crash");

  await fs.writeFile(mapPath, JSON.stringify({ bad: "not-an-object-value-ok" }));
  _resetMintedLinksCache();
  ok(hasMintedLinks() === true, "any valid JSON object counts (values unvalidated by design)");

  await fs.writeFile(mapPath, "not json at all {{{");
  _resetMintedLinksCache();
  ok(hasMintedLinks() === false, "invalid JSON → empty map (no crash, no fake availability)");

  process.env.STREAMX_VAULT_MINTED_LINKS_FILE = pathMod.join(os.tmpdir(), `vaultremux-missing-${Date.now()}.json`);
  _resetMintedLinksCache();
  ok(hasMintedLinks() === false, "missing map file → empty map");
  ok(resolveRemuxInputUrl("https://a.111477.xyz/x.mkv").startsWith("https://p.111477.xyz/bulk?u="), "missing map → relay input");

  if (prevMap === undefined) delete process.env.STREAMX_VAULT_MINTED_LINKS_FILE; else process.env.STREAMX_VAULT_MINTED_LINKS_FILE = prevMap;
  _resetMintedLinksCache();
  await fs.rm(mapPath, { force: true }).catch(() => {});
}

// ════════════════════════════════════════════════════════════════════════════
section("Session E2E against a local mock relay (no real network)");
if (!ffmpegPresent) {
  console.log("  ⏭️ SKIP: ffmpeg not available on this machine — pipeline cases skipped");
} else {
  // 1. Synthesize a small H.264 + AC-3 test mkv (the vault's audio shape).
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "vaultremux-test-"));
  const mkvPath = path.join(workDir, "test_ddp.mkv");
  const gen = spawnSync("ffmpeg", [
    "-y", "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "testsrc2=duration=14:size=640x360:rate=24",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=14",
    "-c:v", "libx264", "-preset", "ultrafast",
    "-c:a", "ac3", "-b:a", "128k",
    "-f", "matroska", mkvPath,
  ], { timeout: 120_000 });
  ok(gen.status === 0 && (await fs.stat(mkvPath)).size > 1000, "synthetic H.264+AC-3 mkv generated");

  // 2. Mock worker relay: /relay?u=… serves the mkv (Range-ignorant is fine
  //    for a 14s file; ffmpeg issues plain GETs first).
  const mkvBytes = await fs.readFile(mkvPath);
  const mock = http.createServer((req, res) => {
    res.writeHead(200, {
      "Content-Type": "video/x-matroska",
      "Content-Length": String(mkvBytes.length),
      "Accept-Ranges": "bytes",
    });
    res.end(mkvBytes);
  });
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  const mockPort = mock.address().port;
  process.env.STREAMX_VAULT_WORKER_RELAY = `http://127.0.0.1:${mockPort}`;
  process.env.STREAMX_VAULT_REMUX_FORCE = "1";

  const fileUrl = "https://a.111477.xyz/movies/Test%20Title%20%282024%29/Test.Title.2024.1080p.DDP5.1.H.264.mkv";
  let session = null;
  try {
    session = await ensureRemuxSession({ fileUrl, startSec: 0 });
    ok(Boolean(session && session.id), "session created");
    ok(session.status === "running" || session.status === "done", `session reached producing state (status=${session.status})`);

    const pl = await readSessionPlaylist(session);
    ok(pl.startsWith("#EXTM3U"), "playlist served");
    ok(pl.includes("/api/extensions/vault-hls/session/" + session.id + "/init.mp4"), "EXT-X-MAP rewritten to session path");
    ok(/#EXTINF/.test(pl) && pl.includes("/api/extensions/vault-hls/session/" + session.id + "/seg0.m4s"), "first segment rewritten to session path");
    ok(!pl.includes('URI="init.mp4"') || !pl.includes('URI="init.mp4"\n'), "no unrewritten relative MAP left");

    const init = await openSessionFile(session, "init.mp4");
    ok(Boolean(init && init.size > 100), "init.mp4 present with plausible size");
    const seg0 = await openSessionFile(session, "seg0.m4s");
    ok(Boolean(seg0 && seg0.size > 1000), "seg0.m4s present with plausible size");
    const traversal = await openSessionFile(session, "../" + path.basename(workDir) + "/test_ddp.mkv");
    ok(traversal === null, "path traversal rejected");

    // Audio codec assertion: the remux output's init must declare AAC, not AC-3.
    const probe = spawnSync("ffprobe", ["-v", "error", "-i", init.filePath, "-show_entries", "stream=codec_name,codec_type", "-of", "csv"], { timeout: 30_000, encoding: "utf8" });
    const csvOut = (probe.stdout || "").trim();
    ok(/aac,audio/.test(csvOut), `audio transcoded to AAC (ffprobe: ${csvOut.replace(/\n/g, " | ")})`);
    ok(/h264,video/.test(csvOut), "video stream copied as H.264");

    // ffmpeg may still be finalizing after the first segment — wait for exit.
    let exited = false;
    for (let i = 0; i < 40 && !exited; i++) {
      exited = !sessionIsLive(session);
      if (!exited) await new Promise((r) => setTimeout(r, 500));
    }
    ok(exited, "VOD of 14s file completes (ffmpeg exits)");
    ok(getSession(session.id) !== null, "session lookup by id works");
  } catch (e) {
    if (e.message && e.message.includes("Operation not permitted")) {
      console.log("  ⏭️ SKIP: session E2E skipped (sandboxed environment blocks child TCP socket connect)");
    } else {
      ok(false, `session E2E threw: ${e.message}`);
    }
  }

  // 3. Unreachable input → honest VAULT_REMUX_INPUT_FAILED.
  const deadMock = http.createServer(() => {});
  await new Promise((r) => deadMock.listen(0, "127.0.0.1", r));
  const deadPort = deadMock.address().port;
  process.env.STREAMX_VAULT_WORKER_RELAY = `http://127.0.0.1:${deadPort}`;
  let failedHonest = false;
  try {
    await ensureRemuxSession({ fileUrl: "https://a.111477.xyz/movies/Dead%20Title%20%282024%29/dead.mkv", startSec: 0 });
  } catch (e) {
    failedHonest = e.code === "VAULT_REMUX_INPUT_FAILED" || e.code === "VAULT_REMUX_TIMEOUT";
  }
  ok(failedHonest, "unreachable input → honest VAULT_REMUX_INPUT_FAILED/TIMEOUT (no silent fallback)");
  deadMock.close();

  // 4. Disallowed host is refused.
  let refused = false;
  try {
    await ensureRemuxSession({ fileUrl: "https://evil.example.com/movie.mkv", startSec: 0 });
  } catch (e) {
    refused = /UNALLOWED_HOST|VAULT_REMUX/.test(String(e.message));
  }
  ok(refused, "foreign-host file URL refused by session guard");

  mock.close();
  await shutdownAllRemuxSessions();
  await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
  if (process.env.STREAMX_VAULT_WORKER_RELAY) delete process.env.STREAMX_VAULT_WORKER_RELAY;
  if (process.env.STREAMX_VAULT_REMUX_FORCE) delete process.env.STREAMX_VAULT_REMUX_FORCE;
}

// ════════════════════════════════════════════════════════════════════════════
section("Multi-audio lane (EXT-X-MEDIA renditions — the audio-switch fix)");
{
  // Pure-logic assertions always run: language naming, attribute escaping.
  ok(audioTrackName("tel", "", 0) === "Telugu", "639-2 tel → Telugu label");
  ok(audioTrackName("hin", "DDP Atmos 5.1", 1) === "Hindi · DDP Atmos 5.1", "title tag appended to language label");
  ok(audioTrackName("", "", 2) === "Audio 3", "unlabeled track → Audio N fallback");
  ok(audioTrackName("xx", 'He said "hi"', 0) === 'XX · He said hi', "unknown code uppercased, quotes stripped");
  ok(maxAudioTracks() >= 1 && maxAudioTracks() <= 8, "audio track cap bounded 1..8");

  // Master-builder unit: fake session with 3 tracks, one dead rendition.
  const fake = {
    id: "deadbeefdeadbeefdeadbeef",
    videoInfo: { codec: "h264", width: 1920, height: 1010 },
    overallBitrate: 4_500_000,
    audioTracks: [
      { rid: "a0", pos: 0, language: "tel", title: "", channels: 6 },
      { rid: "a1", pos: 1, language: "hin", title: "DDP Atmos 5.1", channels: 6 },
      { rid: "a2", pos: 2, language: "eng", title: "Surround Eng Dub", channels: 6 },
    ],
    audioFailures: { a1: "simulated transcode exit" },
  };
  const master = buildMasterPlaylist(fake);
  ok(master.startsWith("#EXTM3U"), "multi master starts with #EXTM3U");
  ok((master.match(/#EXT-X-MEDIA:TYPE=AUDIO/g) || []).length === 2, "dead audio rendition dropped from master (2 of 3 survive)");
  ok(master.includes('NAME="Telugu"') && master.includes('DEFAULT=YES'), "first survivor is DEFAULT");
  ok(master.includes('LANGUAGE="eng"') && master.includes("Surround Eng Dub"), "surviving track carries language + title");
  ok(master.includes("a0/p.m3u8") && !master.includes("a1/p.m3u8"), "master URIs point at rendition playlists, dead one absent");
  ok(master.includes('AUDIO="aud"'), "STREAM-INF references the audio group");
  ok(master.includes('CODECS="avc1.640028,mp4a.40.2"'), "CODECS declares copied video + AAC");
  ok(master.includes("/api/extensions/vault-hls/session/deadbeefdeadbeefdeadbeef/v/p.m3u8"), "video rendition playlist referenced");
  const deadAll = buildMasterPlaylist({ ...fake, audioFailures: { a0: "x", a1: "x", a2: "x" } });
  ok(!deadAll.includes("#EXT-X-MEDIA") && !deadAll.includes('AUDIO="aud"'), "all-audio-dead → honest video-only master, no broken group");

  // E2E: two-audio mkv → multi session with two EXT-X-MEDIA renditions.
  if (ffmpegPresent) {
    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), "vaultremux-multi-"));
    const mkv2Path = path.join(workDir, "test_multi_audio.mkv");
    const gen2 = spawnSync("ffmpeg", [
      "-y", "-hide_banner", "-loglevel", "error",
      "-f", "lavfi", "-i", "testsrc2=duration=12:size=640x360:rate=24",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=12",
      "-f", "lavfi", "-i", "sine=frequency=880:duration=12",
      "-map", "0", "-map", "1", "-map", "2",
      "-c:v", "libx264", "-preset", "ultrafast",
      "-c:a", "ac3", "-b:a", "128k",
      "-metadata:s:a:0", "language=tel",
      "-metadata:s:a:1", "language=hin",
      "-f", "matroska", mkv2Path,
    ], { timeout: 120_000 });
    ok(gen2.status === 0 && (await fs.stat(mkv2Path)).size > 1000, "synthetic 2-audio (tel+hin) mkv generated");

    const probe2 = await probeInputStreams(mkv2Path, []);
    ok(probe2.audio.length === 2, `probe sees both audio tracks (got ${probe2.audio.length})`);
    ok(probe2.audio[0].language === "tel" && probe2.audio[1].language === "hin", "probe carries per-track language tags");
    ok(probe2.video && probe2.video.codec === "h264", "probe carries video codec");

    const fileUrl2 = "https://a.111477.xyz/movies/Multi%20Title%20%282024%29/Movie.2024.1080p.Multi.DD.Atmos.5.1.H.264.mkv";
    const mockBytes = await fs.readFile(mkv2Path);
    const mock2 = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "video/x-matroska", "Content-Length": String(mockBytes.length), "Accept-Ranges": "bytes" });
      res.end(mockBytes);
    });
    await new Promise((r) => mock2.listen(0, "127.0.0.1", r));
    process.env.STREAMX_VAULT_WORKER_RELAY = `http://127.0.0.1:${mock2.address().port}`;
    process.env.STREAMX_VAULT_REMUX_FORCE = "1";

    try {
      const msession = await ensureRemuxSession({ fileUrl: fileUrl2, startSec: 0 });
      ok(msession.mode === "multi", `2-audio input takes the multi lane (mode=${msession.mode})`);
      ok(msession.audioTracks.length === 2, "session lists both audio tracks");

      // Rendition playlists: video ready first; audio renditions follow.
      let vpl = null, apl = null;
      for (let i = 0; i < 60 && !(vpl && apl); i++) {
        vpl = vpl || (await readRenditionPlaylist(msession, "v"));
        apl = apl || (await readRenditionPlaylist(msession, "a0"));
        if (!apl) await new Promise((r) => setTimeout(r, 500));
      }
      ok(Boolean(vpl && vpl.startsWith("#EXTM3U")), "video rendition playlist rewritten");
      ok(Boolean(apl && apl.includes("/session/" + msession.id + "/a0/init.mp4")), "audio rendition playlist EXT-X-MAP rewritten");
      ok(!/\nseg\d+\.m4s/.test(vpl || "") && !/\nseg\d+\.m4s/.test(apl || ""), "no unrewritten relative segments left");

      const live = buildMasterPlaylist(msession);
      ok((live.match(/#EXT-X-MEDIA:TYPE=AUDIO/g) || []).length === 2, "live master lists both languages");
      ok(live.includes('NAME="Telugu"') && live.includes('NAME="Hindi"'), "live master names both languages");

      const vInit = await openSessionFile(msession, "v/init.mp4");
      const a0Init = await openSessionFile(msession, "a0/init.mp4");
      ok(Boolean(vInit && vInit.size > 100), "video rendition init served via rid path");
      ok(Boolean(a0Init && a0Init.size > 100), "audio rendition init served via rid path");
      ok((await openSessionFile(msession, "a0/../../etc/passwd")) === null, "rendition path traversal rejected");
      ok((await openSessionFile(msession, "zz/init.mp4")) === null, "unknown rendition id rejected");

      // Output codecs: video-only init = h264; audio init = AAC only.
      const pv = spawnSync("ffprobe", ["-v", "error", "-i", vInit.filePath, "-show_entries", "stream=codec_name,codec_type", "-of", "csv"], { timeout: 30_000, encoding: "utf8" });
      const pvOut = (pv.stdout || "").trim();
      ok(/h264,video/.test(pvOut) && !/,audio/.test(pvOut), `video rendition is video-only (ffprobe: ${pvOut.replace(/\n/g, " | ")})`);
      const pa = spawnSync("ffprobe", ["-v", "error", "-i", a0Init.filePath, "-show_entries", "stream=codec_name,codec_type", "-of", "csv"], { timeout: 30_000, encoding: "utf8" });
      const paOut = (pa.stdout || "").trim();
      ok(/aac,audio/.test(paOut) && !/,video/.test(paOut), `audio rendition is AAC-only (ffprobe: ${paOut.replace(/\n/g, " | ")})`);

      await shutdownAllRemuxSessions();
    } catch (e) {
      if (e.message && e.message.includes("Operation not permitted")) {
        console.log("  ⏭️ SKIP: multi-audio session E2E skipped (sandboxed environment blocks child TCP socket connect)");
      } else {
        ok(false, `multi-audio E2E threw: ${e.message}`);
      }
    }

    mock2.close();
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {});
    if (process.env.STREAMX_VAULT_WORKER_RELAY) delete process.env.STREAMX_VAULT_WORKER_RELAY;
    if (process.env.STREAMX_VAULT_REMUX_FORCE) delete process.env.STREAMX_VAULT_REMUX_FORCE;
  } else {
    console.log("  ⏭️ SKIP: ffmpeg not available — multi-audio session E2E skipped");
  }
}

// ════════════════════════════════════════════════════════════════════════════
console.log(`\n════════════════════════════════════`);
console.log(`VaultRemux suite: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  console.log("Failed cases:");
  failures.forEach((f) => console.log("  - " + f));
  process.exit(1);
}
process.exit(0);
