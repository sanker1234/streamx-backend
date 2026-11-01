// streamx-backend/providers/streamEngine/VaultRemuxService.js
//
// CineJoy Vault HLS Remux service — turns vault Matroska files (H.264/HEVC +
// DDP/DD+/AC-3/E-AC-3/Atmos audio) into browser-playable fMP4 HLS on the fly.
//
// WHY THIS EXISTS (probe-verified 2026-10-29):
//   • The vault carries the deep multi-language catalog (RRR Hindi 2160p /
//     Telugu 1080p / Multi …), but its files are .mkv with DDP5.1/Atmos audio.
//   • Chromium cannot decode AC-3/E-AC-3 (MediaSource.isTypeSupported probes:
//     ac-3=false, ec-3=false; mkv container via MSE unsupported). A raw vault
//     URL therefore always ends in MediaError code 4 ("Playback Error") —
//     verified in the QA harness today.
//   • ffmpeg 7.1 remuxes them: `-c:v copy` (zero video transcode) +
//     `-c:a aac -ac 2` (audio transcode to universally decodable AAC stereo)
//     → fMP4 HLS that hls.js plays in-frame. Pipeline probe-verified on a
//     synthetic H.264+AC-3 mkv (local + HTTP inputs).
//
// SERVER-SIDE INPUT CONSTRAINT (honest limit):
//   The vanilla vault relay (p.111477.xyz/bulk) CF-challenges server-side
//   clients (403 verified from this deployment). The user-deployed relay
//   worker (scratch/vault-relay-worker, STREAMX_VAULT_WORKER_RELAY) is the
//   supported input path. Remux URLs are only minted when a worker relay is
//   configured (or STREAMX_VAULT_REMUX_FORCE=1 for local testing), so the
//   engine never advertises sources it cannot feed.
//
// Session model:
//   master.m3u8?file=<vault path>&t=<sec>  → stateless mint (engine + route)
//   ensureSession()                        → one ffmpeg per (file, start);
//   segments served from the session dir; missing segment ⇒ 503 + Retry-After
//   (hls.js retries); dead ffmpeg ⇒ 404. Sessions TTL out and are swept.
//
// Design contract (consistent with the other engines):
//   • Honest failures: unreachable input / ffmpeg missing ⇒ error surfaced,
//     never a silent downgrade to a known-unplayable source.
//   • No ffmpeg install side effects: availability is probed, not installed.
//   • Config toggles: STREAMX_VAULT_REMUX=0 (hard off), STREAMX_FFMPEG_BIN,
//     STREAMX_VAULT_REMUX_MAX_SESSIONS, STREAMX_PUBLIC_BASE_URL.
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// ── Configuration ────────────────────────────────────────────────────────────
export const FILESERVER_HOST = (process.env.STREAMX_FILESERVER_HOST || "https://a.111477.xyz").replace(/\/+$/, "");
export const FILESERVER_RELAY = (process.env.STREAMX_FILESERVER_RELAY || "https://p.111477.xyz").replace(/\/+$/, "");

function ffmpegBin() {
  return process.env.STREAMX_FFMPEG_BIN || "ffmpeg";
}

function maxSessions() {
  const n = Number(process.env.STREAMX_VAULT_REMUX_MAX_SESSIONS);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 8) : 3;
}

function sessionTtlMs() {
  const n = Number(process.env.STREAMX_VAULT_REMUX_TTL_MS);
  return Number.isFinite(n) && n > 0 ? n : 30 * 60 * 1000;
}

/** Public base the frontend reaches the backend on (absolute HLS URLs mint). */
export function vaultRemuxApiBase() {
  return String(process.env.STREAMX_PUBLIC_BASE_URL || "http://127.0.0.1:3000").replace(/\/+$/, "");
}

// ── ffmpeg availability (probed, cached) ─────────────────────────────────────
let _ffmpegAvailable = null;
let _ffmpegCheckedAt = 0;

export function _resetFfmpegCache() {
  _ffmpegAvailable = null;
  _ffmpegCheckedAt = 0;
}

export function isFfmpegAvailable(now = Date.now()) {
  if (_ffmpegAvailable !== null && now - _ffmpegCheckedAt < 5 * 60 * 1000) return _ffmpegAvailable;
  try {
    // spawnSync would be simpler but execFileSync of a missing binary throws;
    // this stays async-safe and cheap either way.
    const res = spawnSyncStatus(ffmpegBin(), ["-version"]);
    _ffmpegAvailable = res === 0;
  } catch {
    _ffmpegAvailable = false;
  }
  _ffmpegCheckedAt = now;
  return _ffmpegAvailable;
}

function spawnSyncStatus(bin, args) {
  // Deliberately tiny sync probe; ffmpeg -version takes <100ms.
  const r = spawnSync(bin, args, { timeout: 10_000, stdio: "ignore" });
  if (r.error && r.error.code === "ENOENT") return 127;
  return r.status === null ? 1 : r.status;
}

// ── ffprobe (sibling of the configured ffmpeg binary) ────────────────────────
function ffprobeBin() {
  if (process.env.STREAMX_FFPROBE_BIN) return process.env.STREAMX_FFPROBE_BIN;
  const ff = ffmpegBin();
  if (ff.includes("/") || ff.includes(path.sep)) return path.join(path.dirname(ff), "ffprobe");
  return "ffprobe";
}

/** Max audio tracks remuxed into selectable renditions (bounded transcode load). */
export function maxAudioTracks() {
  const n = Number(process.env.STREAMX_VAULT_REMUX_MAX_AUDIO);
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 8) : 4;
}

// ISO 639 language label map (vault Multi-audio files carry 639-2 codes;
// some releases use 639-1). Anything else falls back to "Audio N".
const LANG_LABELS = {
  tel: "Telugu", hin: "Hindi", eng: "English", tam: "Tamil", mal: "Malayalam",
  kan: "Kannada", ben: "Bengali", mar: "Marathi", pan: "Punjabi", guj: "Gujarati",
  jav: "Japanese", kor: "Korean", zho: "Chinese", chi: "Chinese", tha: "Thai",
  vie: "Vietnamese", fra: "French", fre: "French", deu: "German", ger: "German",
  spa: "Spanish", ita: "Italian", por: "Portuguese", rus: "Russian", ara: "Arabic",
  en: "English", hi: "Hindi", te: "Telugu", ta: "Tamil", ml: "Malayalam", ja: "Japanese",
  ko: "Korean", zh: "Chinese", fr: "French", de: "German", es: "Spanish", it: "Italian",
};

/**
 * Human audio-track name: language label first (surviving-site pattern:
 * language names are how multi-language players label renditions), release
 * title tag appended when non-empty, "Audio N" fallback.
 */
export function audioTrackName(language, title, fallbackIdx) {
  const code = String(language || "").trim().toLowerCase();
  const base = LANG_LABELS[code] || (code ? code.toUpperCase() : "");
  const t = String(title || "").replace(/["\\]/g, "").replace(/[\r\n]+/g, " ").trim().slice(0, 40);
  if (base && t) return `${base} · ${t}`;
  if (base) return base;
  if (t) return t;
  return `Audio ${(Number(fallbackIdx) || 0) + 1}`;
}

function escAttr(s) {
  return String(s || "").replace(/["\\]/g, "").replace(/[\r\n]+/g, " ").trim();
}

/** HLS CODECS string for a copied video codec (audio is always AAC-LC here). */
function videoCodecString(codecName) {
  switch (String(codecName || "").toLowerCase()) {
    case "h264": return "avc1.640028";
    case "hevc": case "h265": return "hvc1.1.6.L93.B0";
    case "av1": return "av01.0.08M.08";
    case "vp9": return "vp09.00.10.08";
    default: return "";
  }
}

/**
 * Probe the input's streams with ffprobe (header reads only — Range-friendly).
 * Returns { video: {codec,width,height}|null, audio: [{pos, codec, channels,
 * language, title}], bitrate } where audio[].pos is the 0-based position among
 * audio streams (the `-map 0:a:<pos>` selector).
 */
export async function probeInputStreams(inputUrl, headerArgs = []) {
  const args = [
    "-v", "error",
    "-show_entries", "stream=index,codec_type,codec_name,width,height,channels:stream_tags=language,title",
    "-show_entries", "format=bit_rate",
    "-of", "json",
    ...headerArgs,
    String(inputUrl),
  ];
  const child = spawn(ffprobeBin(), args, { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => { out += d.toString(); });
  const done = await new Promise((resolve) => {
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } resolve(false); }, 45_000);
    child.on("exit", () => { clearTimeout(timer); resolve(true); });
  });
  if (!done) return { video: null, audio: [], bitrate: 0 };
  let parsed;
  try { parsed = JSON.parse(out); } catch { return { video: null, audio: [], bitrate: 0 }; }
  const streams = Array.isArray(parsed && parsed.streams) ? parsed.streams : [];
  const vid = streams.find((s) => s.codec_type === "video") || null;
  const audio = streams
    .filter((s) => s.codec_type === "audio")
    .slice(0, maxAudioTracks())
    .map((s, pos) => ({
      pos,
      codec: String(s.codec_name || ""),
      channels: Number(s.channels) || 0,
      language: String((s.tags && s.tags.language) || ""),
      title: String((s.tags && s.tags.title) || ""),
    }));
  const bitrate = Number(parsed && parsed.format && parsed.format.bit_rate) || 0;
  return {
    video: vid ? { codec: String(vid.codec_name || ""), width: Number(vid.width) || 0, height: Number(vid.height) || 0 } : null,
    audio,
    bitrate,
  };
}

/** Fallback stream bandwidth estimate when ffprobe yields no bit_rate. */
function estimateBitrate(video) {
  if (video && video.height >= 2000) return 8_000_000;
  if (video && video.height >= 1000) return 4_000_000;
  return 3_000_000;
}

// ── Audio format classification ──────────────────────────────────────────────
// Vault filenames carry release tags (verified: "DDP5.1", "DD.Atmos.5.1",
// "DDP.Atmos", "AC3", "E-AC-3", "TrueHD", "DTS-HD"). Any of these mean the
// audio track is NOT decodable by Chromium and needs the AAC remux.
const SURROUND_RE = /(?:\b|\.)(?:DDP?\.?\d?\.?1|DD\+|AC-?3|E-?AC-?3|DDP|Atmos|TrueHD|DTS(?:-HD)?(?:-MA)?|LPCM|PCM\s?5\.1)(?:\b|\.)/i;

/** True when the filename declares surround/lossless audio browsers can't decode. */
export function isSurroundAudioFile(fileName) {
  return SURROUND_RE.test(String(fileName || ""));
}

/** True when a file explicitly declares AAC/Opus audio (plays natively). */
export function declaresBrowserAudio(fileName) {
  return /(?:\b|\.)(?:AAC(?:\.?\d?\.?1)?|AAC2\.0|HE-?AAC|OPUS)(?:\b|\.)/i.test(String(fileName || ""));
}

// ── Relay URL minting (same contract as LanguageFilesStreamEngine) ───────────
export function workerRelayUrl() {
  return String(process.env.STREAMX_VAULT_WORKER_RELAY || "").trim().replace(/\/+$/, "");
}

export function buildVaultRelayUrl(fileUrl) {
  const worker = workerRelayUrl();
  if (worker) return `${worker}/relay?u=${encodeURIComponent(fileUrl)}`;
  return `${FILESERVER_RELAY}/bulk?u=${encodeURIComponent(fileUrl)}`;
}

/** Guard: only vault-host file URLs may be remuxed (SSRF/open-proxy guard). */
export function isAllowedVaultFileUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl));
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    const host = FILESERVER_HOST.replace(/^https?:\/\//, "").toLowerCase();
    return u.hostname.toLowerCase() === host;
  } catch {
    return false;
  }
}

// ── Minted-link map (operator-provisioned server-friendly inputs) ────────────
// The vault relay challenges ALL datacenter egress (worker + backend IPs —
// probe-verified 2026-10-29 against the deployed cinejoy-vault-relay worker),
// but the relay's own "Mint proxy links" service issues 24h workers.dev
// delivery links that serve unchallenged bytes with Range support (wget/curl
// contract). The operator mints links (browser pass-through of the challenge)
// and lists them in a JSON map { vaultFileUrl: mintedUrl }; the remux input
// resolves through it. Mtime-cached so the file can be refreshed live.
function mintedLinksFile() {
  return String(process.env.STREAMX_VAULT_MINTED_LINKS_FILE || "").trim();
}

let _mintedMap = null;
let _mintedMapMtime = 0;

function loadMintedLinks() {
  const f = mintedLinksFile();
  if (!f) return {};
  try {
    const st = fs.statSync(f);
    if (!_mintedMap || st.mtimeMs > _mintedMapMtime) {
      _mintedMap = JSON.parse(fs.readFileSync(f, "utf8"));
      _mintedMapMtime = st.mtimeMs;
    }
    return _mintedMap && typeof _mintedMap === "object" ? _mintedMap : {};
  } catch {
    return {};
  }
}

export function hasMintedLinks() {
  return Object.keys(loadMintedLinks()).length > 0;
}

/** ffmpeg input for a vault file: minted link when provisioned, relay otherwise. */
export function resolveRemuxInputUrl(fileUrl) {
  const key = String(fileUrl || "");
  const map = loadMintedLinks();
  return map[key] || buildVaultRelayUrl(key);
}

/** Test hook: forget the cached map (fresh env/stat reads). */
export function _resetMintedLinksCache() {
  _mintedMap = null;
  _mintedMapMtime = 0;
}

/**
 * Is the remux path mintable right now? Requires: enabled, ffmpeg present,
 * and a server-reachable input (worker relay, or STREAMX_VAULT_REMUX_FORCE=1
 * for local mock testing).
 */
export function vaultRemuxMintable() {
  if (process.env.STREAMX_VAULT_REMUX === "0") return false;
  if (process.env.STREAMX_VAULT_REMUX_FORCE === "1") return isFfmpegAvailable();
  // Server-reachable input: the operator-deployed worker relay, OR provisioned
  // minted links (the vault's own wget/curl delivery edges), or explicit force.
  return (Boolean(workerRelayUrl()) || hasMintedLinks()) && isFfmpegAvailable();
}

/** Stateless master-playlist URL the engine mints for a vault file. */
export function mintVaultRemuxUrl(vaultFilePath, { startSec = 0 } = {}) {
  const file = String(vaultFilePath || "");
  const abs = file.startsWith("http") ? file : `${FILESERVER_HOST}${file.startsWith("/") ? "" : "/"}${file}`;
  const t = Number.isFinite(Number(startSec)) && Number(startSec) > 0 ? Math.floor(Number(startSec)) : 0;
  return `${vaultRemuxApiBase()}/api/extensions/vault-hls/master.m3u8?file=${encodeURIComponent(abs)}&t=${t}`;
}

// ── Session manager ──────────────────────────────────────────────────────────
const sessions = new Map(); // id → session record
let sweeperTimer = null;

// Orphan prevention (probe-verified 2026-10-29): ffmpeg children outlive a
// killed backend (SIGTERM to node does not cascade), and orphaned remux jobs
// keep consuming minted-link connections (the mint service caps concurrent
// downloads per IP — stray jobs directly cause 429s for live sessions).
// Kill every session's children on process signals / normal exit.
let _shutdownHooksInstalled = false;
function installShutdownHooks() {
  if (_shutdownHooksInstalled) return;
  _shutdownHooksInstalled = true;
  const killAll = () => {
    for (const id of [...sessions.keys()]) killSession(id, "process-shutdown");
  };
  process.once("SIGTERM", () => { killAll(); setTimeout(() => process.exit(0), 250); });
  process.once("SIGINT", () => { killAll(); setTimeout(() => process.exit(0), 250); });
  process.once("exit", killAll);
}

function sessionKey(fileUrl, startSec) {
  return crypto.createHash("sha1").update(`${fileUrl}@${startSec}`).digest("hex").slice(0, 24);
}

function startSweeper() {
  if (sweeperTimer) return;
  sweeperTimer = setInterval(() => {
    const now = Date.now();
    for (const [id, s] of sessions) {
      if (now - s.lastAccessAt > sessionTtlMs()) {
        killSession(id, "ttl-expired");
      }
    }
    // keep the timer alive only while sessions exist
    if (sessions.size === 0 && sweeperTimer) {
      clearInterval(sweeperTimer);
      sweeperTimer = null;
    }
  }, 60 * 1000);
  if (sweeperTimer.unref) sweeperTimer.unref();
}

function killSession(id, reason) {
  const s = sessions.get(id);
  if (!s) return;
  sessions.delete(id);
  try {
    for (const c of (s.children || (s.child ? [s.child] : []))) {
      if (c && c.exitCode === null) c.kill("SIGKILL");
    }
  } catch { /* already gone */ }
  s.status = "killed";
  s.reason = reason;
  // best-effort cleanup; session dirs are under os.tmpdir()
  fsp.rm(s.dir, { recursive: true, force: true }).catch(() => {});
}

/** Evict the oldest session when over capacity. */
function enforceCapacity() {
  while (sessions.size >= maxSessions()) {
    let oldestId = null;
    let oldestAt = Infinity;
    for (const [id, s] of sessions) {
      if (s.lastAccessAt < oldestAt) {
        oldestAt = s.lastAccessAt;
        oldestId = id;
      }
    }
    if (oldestId === null) break;
    killSession(oldestId, "capacity-evicted");
  }
}

/**
 * Compose ffmpeg "-headers" args for the vault relay input.
 *
 * CF clearance passthrough (probe-verified 2026-10-29): the vault relay
 * challenges ALL datacenter egress (worker / backend IPs — the deployed
 * cinejoy-vault-relay worker gets challenged too), so the ONLY server-side
 * path is borrowing a browser-solved clearance. cf_clearance is bound to
 * (IP + User-Agent): the backend runs on the same machine as the user's
 * browser (same public IP), so with STREAMX_VAULT_CF_CLEARANCE (cookie
 * value) + STREAMX_VAULT_CF_UA (the exact UA of the browser that solved the
 * challenge) the relay's CF check passes. Without them the default UA is
 * used and the input fetch will fail with an honest VAULT_REMUX_INPUT_FAILED.
 */
export function buildRemuxHeaderArgs(userHeaders = {}) {
  const headerPairs = Object.entries(userHeaders || {})
    .filter(([k]) => !/^host$/i.test(k) && !/^cookie$/i.test(k) && !/^user-agent$/i.test(k))
    .map(([k, v]) => `${k}: ${v}`);

  const cfClearance = String(process.env.STREAMX_VAULT_CF_CLEARANCE || "").trim();
  const cfUa = String(process.env.STREAMX_VAULT_CF_UA || "").trim();
  const ua = cfUa || "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
  headerPairs.push(`User-Agent: ${ua}`);
  if (cfClearance) headerPairs.push(`Cookie: cf_clearance=${cfClearance}`);

  return ["-headers", headerPairs.join("\r\n") + "\r\n"];
}

/**
 * Create (or reuse) a remux session for (fileUrl, startSec).
 * Resolves once ffmpeg has produced the playlist AND its first segment
 * (or errored). The returned record has { id, dir, status, error }.
 */
export async function ensureRemuxSession({ fileUrl, startSec = 0, headers = {}, inputUrlOverride = null }) {
  if (process.env.STREAMX_VAULT_REMUX === "0") {
    throw new Error("VAULT_REMUX_DISABLED");
  }
  if (!isFfmpegAvailable()) {
    throw new Error("VAULT_REMUX_NO_FFMPEG");
  }
  const url = String(fileUrl || "");
  if (!isAllowedVaultFileUrl(url) && !process.env.STREAMX_VAULT_REMUX_FORCE) {
    throw new Error("VAULT_REMUX_UNALLOWED_HOST");
  }
  const t = Number.isFinite(Number(startSec)) ? Math.max(0, Math.floor(Number(startSec))) : 0;
  const key = sessionKey(url, t);
  const existing = sessions.get(key);
  if (existing) {
    existing.lastAccessAt = Date.now();
    return existing;
  }
  enforceCapacity();

  const id = key;

  const input = inputUrlOverride || resolveRemuxInputUrl(url);
  const headerArgs = buildRemuxHeaderArgs(headers);

  // Probe the input first: multi-audio files (vault "Multi" releases carry one
  // eac3 track per language) get the Netflix-style multi-rendition lane — one
  // video rendition (stream copy) + one AAC audio rendition per language — so
  // hls.js exposes selectable audioTracks and the player's audio menu lists
  // every language. Single-audio files keep the proven single-job lane.
  const probe = await probeInputStreams(input, headerArgs);
  const multi = probe.audio.length >= 2;

  const commonArgs = [
    "-y", "-hide_banner", "-loglevel", "error",
    ...(t > 0 ? ["-ss", String(t)] : []),
    ...headerArgs,
    "-i", input,
  ];
  const hlsArgs = [
    "-f", "hls",
    "-hls_time", "6",
    "-hls_playlist_type", "event",
    "-hls_list_size", "0",
    "-hls_segment_type", "fmp4",
    "-hls_allow_cache", "0",
  ];

  const dir = path.join(os.tmpdir(), `streamx-vault-remux-${id}`);
  await fsp.mkdir(dir, { recursive: true });

  const session = {
    id,
    dir,
    fileUrl: url,
    startSec: t,
    mode: multi ? "multi" : "single",
    // multi: v/ + a{pos}/ rendition subdirs; single: ffmpeg's own master layout
    videoInfo: probe.video,
    overallBitrate: probe.bitrate || estimateBitrate(probe.video),
    audioTracks: probe.audio.map((a) => ({
      rid: `a${a.pos}`,
      pos: a.pos,
      language: a.language,
      title: a.title,
      channels: a.channels,
    })),
    audioFailures: {},
    children: [],
    child: null, // single-mode job (kept for legacy consumers)
    status: "starting",
    error: null,
    stderrTail: "",
    createdAt: Date.now(),
    lastAccessAt: Date.now(),
  };

  const wireChild = (child, { fatal = false, rid = null } = {}) => {
    let stderrTail = "";
    child.stderr.on("data", (d) => {
      stderrTail = (stderrTail + d.toString()).slice(-4000);
      if (fatal) session.stderrTail = stderrTail;
    });
    child.on("exit", (code) => {
      if (fatal) {
        session.exitCode = code;
        if (session.status === "running" || session.status === "starting") {
          session.status = code === 0 ? "done" : "error";
          if (code !== 0) session.error = stderrTail.slice(-500);
          session.stderrTail = stderrTail;
        }
      } else if (code !== 0 && rid) {
        // A dead audio rendition is dropped from the master (video keeps
        // playing); if it was the only/DEFAULT track the master builder
        // promotes the first survivor instead of lying with a broken group.
        session.audioFailures[rid] = stderrTail.slice(-300);
      }
    });
    return child;
  };

  if (multi) {
    // Multi lane — ONE ffmpeg process, N+1 HLS outputs (one input connection).
    // CONSTRAINT (probe-verified 2026-10-29): minted links allow only 2
    // simultaneous downloads per IP, so per-rendition ffmpeg jobs 429 on the
    // shared input. Multiple outputs share a single connection: v/p.m3u8
    // (video copy) + a{pos}/p.m3u8 (one AAC transcode per language track).
    await fsp.mkdir(path.join(dir, "v"), { recursive: true });
    const outArgs = [
      "-map", "0:v:0", "-an", "-c:v", "copy",
      ...hlsArgs,
      "-hls_segment_filename", path.join(dir, "v", "seg%d.m4s"),
      path.join(dir, "v", "p.m3u8"),
    ];
    for (const tr of session.audioTracks) {
      await fsp.mkdir(path.join(dir, tr.rid), { recursive: true });
      outArgs.push(
        "-map", `0:a:${tr.pos}`,
        "-c:a", "aac", "-b:a", "192k", "-ac", "2",
        ...hlsArgs,
        "-hls_segment_filename", path.join(dir, tr.rid, "seg%d.m4s"),
        path.join(dir, tr.rid, "p.m3u8"),
      );
    }
    const child = spawn(ffmpegBin(), [...commonArgs, ...outArgs], { stdio: ["ignore", "ignore", "pipe"] });
    session.children.push(wireChild(child, { fatal: true }));
  } else {
    // Single lane (proven): one job, video copy + first audio → AAC.
    const args = [
      ...commonArgs,
      "-map", "0:v:0", "-map", "0:a:0?",
      "-c:v", "copy",
      "-c:a", "aac", "-b:a", "192k", "-ac", "2",
      ...hlsArgs,
      "-hls_segment_filename", path.join(dir, "seg%d.m4s"),
      path.join(dir, "master.m3u8"),
    ];
    const child = spawn(ffmpegBin(), args, { stdio: ["ignore", "ignore", "pipe"] });
    session.child = child;
    session.children.push(wireChild(child, { fatal: true }));
  }

  sessions.set(id, session);
  startSweeper();
  installShutdownHooks();

  // Wait for the VIDEO rendition's first segment (or failure). Video copy
  // produces it in seconds; audio transcodes continue in parallel and their
  // playlists may still be pending when playback starts (503 + Retry-After).
  const playlistFile = multi ? path.join(dir, "v", "p.m3u8") : path.join(dir, "master.m3u8");
  const segPattern = multi ? /seg\d+\.m4s/ : /seg\d+\.m4s/;
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    if (session.status === "error") {
      const err = new Error(`VAULT_REMUX_INPUT_FAILED: ${(session.error || "ffmpeg exited non-zero").slice(0, 300)}`);
      err.code = "VAULT_REMUX_INPUT_FAILED";
      throw err;
    }
    try {
      const pl = await fsp.readFile(playlistFile, "utf8");
      if (segPattern.test(pl)) {
        session.status = "running";
        return session;
      }
    } catch { /* playlist not written yet */ }
    const fatalChild = multi ? session.children[0] : session.child;
    if (fatalChild && fatalChild.exitCode !== null && fatalChild.exitCode !== 0) {
      session.status = "error";
      session.error = session.stderrTail || "video rendition ffmpeg exited non-zero";
      const err = new Error(`VAULT_REMUX_INPUT_FAILED: ${session.error}`);
      err.code = "VAULT_REMUX_INPUT_FAILED";
      throw err;
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  killSession(id, "readiness-timeout");
  const err = new Error("VAULT_REMUX_TIMEOUT: ffmpeg produced no segments within 45s");
  err.code = "VAULT_REMUX_TIMEOUT";
  throw err;
}

/** Rewritten playlist for a SINGLE-mode session: ffmpeg's own master.m3u8. */
export async function readSessionPlaylist(session) {
  const raw = await fsp.readFile(path.join(session.dir, "master.m3u8"), "utf8");
  const base = `/api/extensions/vault-hls/session/${session.id}/`;
  return raw
    .replace(/URI="(init\.mp4)"/g, `URI="${base}init.mp4"`)
    .replace(/^(seg\d+\.m4s)$/gm, `${base}$1`);
}

/**
 * Master playlist for a MULTI-mode session: one video rendition + selectable
 * audio renditions in one EXT-X-MEDIA group (the Netflix/HLS multi-audio
 * pattern — exactly what makes hls.js expose switchable audioTracks).
 */
export function buildMasterPlaylist(session) {
  const base = `/api/extensions/vault-hls/session/${session.id}`;
  const survivors = (session.audioTracks || []).filter((tr) => !session.audioFailures || !session.audioFailures[tr.rid]);

  const lines = ["#EXTM3U", "#EXT-X-VERSION:7"];
  const usedNames = new Set();
  survivors.forEach((tr, i) => {
    let name = audioTrackName(tr.language, tr.title, i);
    let n = 2;
    while (usedNames.has(name)) name = `${name} ${n++}`;
    usedNames.add(name);
    const attrs = [
      "TYPE=AUDIO",
      'GROUP-ID="aud"',
      `NAME="${escAttr(name)}"`,
      `LANGUAGE="${escAttr(tr.language || "")}"`,
      i === 0 ? "DEFAULT=YES,AUTOSELECT=YES" : "DEFAULT=NO,AUTOSELECT=NO",
      tr.channels ? `CHANNELS="${tr.channels}"` : "",
    ].filter(Boolean).join(",");
    lines.push(`#EXT-X-MEDIA:${attrs},URI="${base}/${tr.rid}/p.m3u8"`);
  });

  const vCodec = videoCodecString(session.videoInfo && session.videoInfo.codec);
  const codecs = [vCodec, survivors.length ? "mp4a.40.2" : ""].filter(Boolean).join(",");
  const bw = session.overallBitrate || 4_000_000;
  lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${bw}${codecs ? `,CODECS="${codecs}"` : ""}${survivors.length ? ',AUDIO="aud"' : ""}`);
  // When every audio rendition died, the group is dropped entirely: an honest
  // video-only master (the video rendition itself stays valid) rather than a
  // master that references a broken audio group.
  lines.push(`${base}/v/p.m3u8`);
  return lines.join("\n") + "\n";
}

/**
 * Rewritten rendition playlist (v/ or a{N}/): init + segment URIs →
 * session-scoped paths (`.../session/{id}/{rid}/{file}`).
 */
export async function readRenditionPlaylist(session, rid) {
  const safeRid = String(rid || "");
  if (!/^[a-z][0-9]{0,2}$/.test(safeRid)) return null;
  let raw;
  try {
    raw = await fsp.readFile(path.join(session.dir, safeRid, "p.m3u8"), "utf8");
  } catch {
    return null; // not produced yet (audio transcode pending) — controller 503s
  }
  const base = `/api/extensions/vault-hls/session/${session.id}/${safeRid}`;
  return raw
    .replace(/URI="(init\.mp4)"/g, `URI="${base}/init.mp4"`)
    .replace(/^(seg\d+\.m4s)$/gm, `${base}/$1`);
}

/** Serve a session file (legacy `name` or rendition `{rid}/{name}`). No traversal. */
export async function openSessionFile(session, name) {
  const safe = String(name || "");
  const rend = /^([a-z][0-9]{0,2})\/([A-Za-z0-9_.-]+)$/.exec(safe);
  const rel = rend ? path.join(rend[1], rend[2]) : (safe.includes("/") ? null : safe);
  if (!rel || rel.includes("..")) return null;
  const full = path.join(session.dir, rel);
  try {
    const st = await fsp.stat(full);
    if (!st.isFile()) return null;
    return { filePath: full, size: st.size };
  } catch {
    return null;
  }
}

/** Session lookup by id (touches lastAccess). */
export function getSession(id) {
  const s = sessions.get(String(id || ""));
  if (s) s.lastAccessAt = Date.now();
  return s || null;
}

/** True when the session still has an ffmpeg job producing output. */
export function sessionIsLive(session) {
  const kids = (session && session.children) || (session && session.child ? [session.child] : []);
  return kids.some((c) => c && c.exitCode === null);
}

/** Test/process-shutdown hook: kill everything. */
export async function shutdownAllRemuxSessions() {
  for (const id of [...sessions.keys()]) killSession(id, "shutdown");
}
