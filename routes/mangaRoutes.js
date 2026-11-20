// streamx-backend/routes/mangaRoutes.js
// Routes for /api/manga/* — mounted by server.js at /api/manga
// Does NOT modify animeRoutes.js or tmdbRoutes.js

import express from "express";
import * as mangaController from "../controllers/mangaController.js";

const router = express.Router();

// ── Metadata (AniList) ────────────────────────────────────────────────────────
router.get("/trending",   mangaController.getTrending);
router.get("/latest",     mangaController.getLatest);
router.get("/popular",    mangaController.getPopular);
router.get("/top-rated",  mangaController.getTopRated);
router.get("/manhwa",     mangaController.getManhwa);
router.get("/manhua",     mangaController.getManhua);
router.get("/novels",     mangaController.getNovels);
router.get("/search",     mangaController.getSearch);
router.get("/details/:id", mangaController.getDetails);
router.get("/details/*mangaPath", mangaController.getDetails);

// ── Chapters & Pages (ReaderProvider registry with fallback) ─────────────────
router.get("/chapters/:id",       mangaController.getChapters);
router.get("/chapters/*mangaPath", mangaController.getChapters);
router.get("/pages",              mangaController.getChapterPages);
router.get("/pages/:chapterId",   mangaController.getChapterPages);
router.get("/pages/*chapterPath", mangaController.getChapterPages);
router.get("/read",               mangaController.getChapterPages);
router.get("/read/:chapterId",    mangaController.getChapterPages);
router.get("/read/:mangaId/:chapterId", mangaController.getChapterPages);
router.get("/read/*chapterPath",  mangaController.getChapterPages);
router.get("/image",              mangaController.proxyMangaImage);

// ── Provider Management ───────────────────────────────────────────────────────
router.get("/providers/health",   mangaController.getProvidersHealth);
router.get("/providers/search",   mangaController.searchProvider);

export default router;
