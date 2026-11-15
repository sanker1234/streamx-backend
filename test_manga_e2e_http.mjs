import express from "express";
import mangaRoutes from "./routes/mangaRoutes.js";
import "./providers/index.js";
import assert from "node:assert/strict";

const app = express();
app.use(express.json());
app.use("/api/manga", mangaRoutes);

const server = app.listen(4920, async () => {
  console.log("=== Testing Manga E2E HTTP Endpoints ===");
  try {
    // 1. Trending
    console.log("1. Testing GET /api/manga/trending...");
    const resTrending = await fetch("http://127.0.0.1:4920/api/manga/trending");
    assert.equal(resTrending.status, 200, "Trending endpoint must return HTTP 200");
    const jsonTrending = await resTrending.json();
    assert.ok(jsonTrending.results && jsonTrending.results.length > 0, "Trending must return results");
    console.log(`✔ Trending endpoint returned ${jsonTrending.results.length} items (provider: ${jsonTrending.provider})`);

    // 2. Search
    console.log("2. Testing GET /api/manga/search?q=Solo+Leveling...");
    const resSearch = await fetch("http://127.0.0.1:4920/api/manga/search?q=Solo+Leveling");
    assert.equal(resSearch.status, 200, "Search endpoint must return HTTP 200");
    const jsonSearch = await resSearch.json();
    assert.ok(jsonSearch.results && jsonSearch.results.length > 0, "Search must return results");
    console.log(`✔ Search returned ${jsonSearch.results.length} titles`);
    const mangaId = jsonSearch.results[0].id;

    // 3. Details
    console.log(`3. Testing GET /api/manga/details/${mangaId}...`);
    const resDetails = await fetch(`http://127.0.0.1:4920/api/manga/details/${mangaId}`);
    assert.equal(resDetails.status, 200, "Details endpoint must return HTTP 200");
    const jsonDetails = await resDetails.json();
    assert.ok(jsonDetails.chapters && jsonDetails.chapters.length > 0, "Details must include chapters");
    console.log(`✔ Details returned: "${jsonDetails.title}" with ${jsonDetails.chapters.length} chapters`);
    const chapterId = jsonDetails.chapters[0].id;

    // 4. Read / Pages
    console.log(`4. Testing GET /api/manga/read/${mangaId}/${chapterId}...`);
    const resPages = await fetch(`http://127.0.0.1:4920/api/manga/read/${mangaId}/${chapterId}`);
    assert.equal(resPages.status, 200, "Read endpoint must return HTTP 200");
    const jsonPages = await resPages.json();
    assert.ok(jsonPages.pages && jsonPages.pages.length > 0, "Read endpoint must return pages");
    console.log(`✔ Read endpoint returned ${jsonPages.pages.length} pages`);

    console.log("\nALL E2E HTTP TESTS PASSED!");
  } catch (err) {
    console.error("E2E Test Failed:", err);
    process.exitCode = 1;
  } finally {
    server.close();
  }
});

