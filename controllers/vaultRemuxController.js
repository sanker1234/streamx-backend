// streamx-backend/controllers/vaultRemuxController.js
//
// HTTP surface for the Vault HLS Remux service (VaultRemuxService):
//   GET /api/extensions/vault-hls/master.m3u8?file=<vault URL>&t=<sec>
//     → resolves/creates the ffmpeg session and returns the LIVE playlist
//       with session-scoped segment URIs.
//   GET /api/extensions/vault-hls/session/:sid/:name
//     → serves init.mp4 / segN.m4s with Range support. A not-yet-produced
//       segment returns 503 + Retry-After while ffmpeg is live (hls.js
//       retries); a dead session returns 404.
//
// Security:
//   • file param must be an allowed vault host URL (SSRF guard in service).
//   • file names are pattern-checked (no traversal).
//   • CORS is handled by the global app middleware (hls.js fetches these
//     cross-origin from the SPA origin).
import fs from "node:fs";
import {
  ensureRemuxSession,
  readSessionPlaylist,
  readRenditionPlaylist,
  buildMasterPlaylist,
  openSessionFile,
  getSession,
  sessionIsLive,
  isAllowedVaultFileUrl,
} from "../providers/streamEngine/VaultRemuxService.js";

function errorStatusFor(code) {
  switch (code) {
    case "VAULT_REMUX_DISABLED": return 409;
    case "VAULT_REMUX_NO_FFMPEG": return 503;
    case "VAULT_REMUX_INPUT_FAILED": return 502;
    case "VAULT_REMUX_TIMEOUT": return 504;
    case "VAULT_REMUX_UNALLOWED_HOST": return 403;
    default: return 500;
  }
}

export async function vaultRemuxMaster(req, res) {
  try {
    const file = String(req.query.file || "");
    if (!file) {
      return res.status(400).json({ success: false, error: "INVALID_PARAMETERS", message: "file query parameter is required" });
    }
    if (!isAllowedVaultFileUrl(file)) {
      return res.status(403).json({ success: false, error: "VAULT_REMUX_UNALLOWED_HOST", message: "file must be an allowed vault host URL" });
    }
    const t = Number(req.query.t) || 0;
    const session = await ensureRemuxSession({ fileUrl: file, startSec: t });
    // multi mode: hand-built master (video rendition + EXT-X-MEDIA audio
    // group). single mode: ffmpeg's own master.m3u8, URIs rewritten.
    const playlist = session.mode === "multi"
      ? buildMasterPlaylist(session)
      : await readSessionPlaylist(session);
    res.set({
      "Content-Type": "application/vnd.apple.mpegurl",
      "Cache-Control": "no-store",
    });
    return res.send(playlist);
  } catch (err) {
    const code = err && err.code ? err.code : "VAULT_REMUX_FAILED";
    return res.status(errorStatusFor(code)).json({
      success: false,
      error: code,
      message: String(err && err.message ? err.message : "vault remux failed"),
    });
  }
}

/** Rendition playlist (multi mode): `.../session/:sid/:rid/p.m3u8`, rid = v | a0..aN. */
export async function vaultRemuxRenditionPlaylist(req, res) {
  const session = getSession(req.params.sid);
  if (!session || session.mode !== "multi") {
    return res.status(404).json({ success: false, error: "VAULT_REMUX_SESSION_GONE", message: "remux session not found, expired, or single-mode" });
  }
  const playlist = await readRenditionPlaylist(session, req.params.rid);
  if (playlist == null) {
    if (sessionIsLive(session)) {
      // Audio transcode still producing its first segment — hls.js retries.
      return res.status(503).set("Retry-After", "2").json({
        success: false,
        error: "VAULT_REMUX_RENDITION_PENDING",
        message: "rendition playlist is still being produced",
      });
    }
    return res.status(404).json({ success: false, error: "VAULT_REMUX_FILE_NOT_FOUND", message: "no such rendition playlist" });
  }
  res.set({ "Content-Type": "application/vnd.apple.mpegurl", "Cache-Control": "no-store" });
  return res.send(playlist);
}

function serveSessionFileReply(req, res, opened, name) {
  const total = opened.size;
  const headers = {
    "Content-Type": /init\.mp4$/.test(String(name)) ? "video/mp4" : "video/iso.segment",
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
  };
  const range = req.headers.range;
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(String(range));
    if (m) {
      let start = m[1] === "" ? null : Number(m[1]);
      let end = m[2] === "" ? null : Number(m[2]);
      if (start === null && end !== null) {
        start = Math.max(0, total - end);
        end = total - 1;
      } else {
        if (start === null) start = 0;
        if (end === null || end >= total) end = total - 1;
      }
      if (start <= end && start < total) {
        headers["Content-Range"] = `bytes ${start}-${end}/${total}`;
        headers["Content-Length"] = String(end - start + 1);
        res.writeHead(206, headers);
        fs.createReadStream(opened.filePath, { start, end }).pipe(res);
        return;
      }
    }
    res.writeHead(416, { "Content-Range": `bytes */${total}` });
    return res.end();
  }
  headers["Content-Length"] = String(total);
  res.writeHead(200, headers);
  fs.createReadStream(opened.filePath).pipe(res);
}

export async function vaultRemuxFile(req, res) {
  const session = getSession(req.params.sid);
  if (!session) {
    return res.status(404).json({ success: false, error: "VAULT_REMUX_SESSION_GONE", message: "remux session not found or expired" });
  }
  const opened = await openSessionFile(session, req.params.name);
  if (!opened) {
    const isSegment = /seg\d+\.m4s$/.test(String(req.params.name || ""));
    if (sessionIsLive(session) && isSegment) {
      // ffmpeg has not written this segment yet — hls.js honours Retry-After.
      return res.status(503).set("Retry-After", "1").json({
        success: false,
        error: "VAULT_REMUX_SEGMENT_PENDING",
        message: "segment is still being produced",
      });
    }
    return res.status(404).json({ success: false, error: "VAULT_REMUX_FILE_NOT_FOUND", message: "no such remux output" });
  }
  return serveSessionFileReply(req, res, opened, req.params.name);
}

/** Rendition file (multi mode): `.../session/:sid/:rid/:file` — rid = v | a0..aN. */
export async function vaultRemuxRenditionFile(req, res) {
  const session = getSession(req.params.sid);
  if (!session || session.mode !== "multi") {
    return res.status(404).json({ success: false, error: "VAULT_REMUX_SESSION_GONE", message: "remux session not found, expired, or single-mode" });
  }
  const rel = `${String(req.params.rid)}/${String(req.params.file)}`;
  const opened = await openSessionFile(session, rel);
  if (!opened) {
    const isSegment = /seg\d+\.m4s$/.test(String(req.params.file || ""));
    if (sessionIsLive(session) && isSegment) {
      // Audio transcode lags the video copy (AAC of a 3h file) — hls.js retries.
      return res.status(503).set("Retry-After", "1").json({
        success: false,
        error: "VAULT_REMUX_SEGMENT_PENDING",
        message: "rendition segment is still being produced",
      });
    }
    return res.status(404).json({ success: false, error: "VAULT_REMUX_FILE_NOT_FOUND", message: "no such rendition output" });
  }
  return serveSessionFileReply(req, res, opened, req.params.file);
}
