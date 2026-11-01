// streamx-backend/routes/extensionRoutes.js
import express from "express";
import * as extensionController from "../controllers/extensionController.js";
import * as vaultRemuxController from "../controllers/vaultRemuxController.js";

const router = express.Router();

router.get("/", extensionController.listExtensions);
router.get("/health", extensionController.getHealthReport);
router.get("/proxy", extensionController.proxyMediaStream);
router.get("/sources/:media/:id", extensionController.resolvePlaybackSources);
// Vault HLS Remux (multi-language vault files with browser-undecodable DDP/
// AC-3 audio → server-side fMP4 HLS: video copy, audio → AAC). Registered
// before the /:id catch-all.
//   master.m3u8?file=&t=  → session master playlist (multi-audio: EXT-X-MEDIA)
//   session/:sid/:rid/p.m3u8          → rendition playlist (rid = v | a0..aN)
//   session/:sid/:rid/:file           → rendition init/segment
//   session/:sid/:name                → legacy single-mode files
router.get("/vault-hls/master.m3u8", vaultRemuxController.vaultRemuxMaster);
router.get("/vault-hls/session/:sid/:rid/p.m3u8", vaultRemuxController.vaultRemuxRenditionPlaylist);
router.get("/vault-hls/session/:sid/:rid/:file", vaultRemuxController.vaultRemuxRenditionFile);
router.get("/vault-hls/session/:sid/:name", vaultRemuxController.vaultRemuxFile);
router.get("/:id", extensionController.getExtensionDetails);
router.post("/:id/toggle", extensionController.toggleExtension);

export default router;
