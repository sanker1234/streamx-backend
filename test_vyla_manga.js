import VylaSDK from "@vyla-entertainment/sdk";
import assert from "node:assert/strict";

const sdk = new VylaSDK({ tmdbApiKey: "dummy" });

async function runTest() {
  console.log("=== Testing Vyla Manga Integration in Backend ===");
  
  // 1. Trending / Search test
  const trending = await sdk.searchManga("", 1, 12);
  assert.ok(trending && trending.results && trending.results.length > 0, "Trending manga must return results");
  console.log(`✔ Trending manga fetched successfully (${trending.results.length} items)`);
  
  const sample = trending.results[0];
  console.log(`Sample Manga: ID=${sample.id}, Title="${sample.title}", Poster="${sample.poster}"`);
  
  // 2. Details and Chapters test
  const details = await sdk.getManga(sample.id);
  assert.ok(details && details.chapters && details.chapters.length > 0, "Manga details must include chapters");
  console.log(`✔ Manga details fetched successfully: "${details.title}" has ${details.totalChapters} chapters`);
  
  const sampleChapter = details.chapters[0];
  console.log(`Sample Chapter: ID=${sampleChapter.id}, Num=${sampleChapter.number}, Title="${sampleChapter.title}"`);
  
  // 3. Chapter Pages test
  const pagesData = await sdk.getMangaChapter(sample.id, sampleChapter.id);
  assert.ok(pagesData && pagesData.pages && pagesData.pages.length > 0, "Chapter must return pages array");
  console.log(`✔ Chapter pages fetched successfully: ${pagesData.pages.length} pages resolved`);
  console.log(`Sample Page 1: URL="${pagesData.pages[0].url}" (Aspect=${pagesData.pages[0].aspectRatio})`);
  
  console.log("\nAll Vyla Manga Backend Integration Tests PASSED!");
}

runTest().catch(err => {
  console.error("Test failed:", err);
  process.exit(1);
});

