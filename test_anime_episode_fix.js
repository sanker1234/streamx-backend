import assert from "node:assert";
import fs from "node:fs";

const BASE = process.env.TEST_BACKEND_URL || "http://127.0.0.1:3000";

async function fetchJson(path) {
  const res = await fetch(`${BASE}${path}`, { signal: AbortSignal.timeout(20000) });
  const data = await res.json();
  return { status: res.status, data };
}

console.log("==========================================================================");
console.log("   CineJoy / StreamX — Anime Episode Service Regression Suite             ");
console.log("==========================================================================");

let passed = 0;
function pass(msg) {
  console.log(`  ✔ [PASS] ${msg}`);
  passed++;
}

// 1. Anime 210482 (ONA 2: STEEL BALL RUN JoJo's Bizarre Adventure 2nd - 3rd STAGE)
const ep210482 = await fetchJson("/api/anime/episodes/210482?provider=server1");
assert.strictEqual(ep210482.status, 200, `Expected HTTP 200 for 210482 server1, got ${ep210482.status}: ${ep210482.data?.error}`);
assert.strictEqual(ep210482.data.success, true);
assert.strictEqual(ep210482.data.provider, "server1");
assert(Array.isArray(ep210482.data.episodes) && ep210482.data.episodes.length >= 10, `Expected >= 10 episodes for 210482, got ${ep210482.data.episodes?.length}`);
assert.strictEqual(ep210482.data.episodes[0].episode_number, 1);
pass(`Anime 210482 (ONA 2) resolved ${ep210482.data.episodes.length} real episodes on server1 (${ep210482.data.sourceProvider})`);

// 2. ONA 1 relation (190327: STEEL BALL RUN 1st STAGE) must remain mapped distinctly (not confused with 210482)
const ep190327 = await fetchJson("/api/anime/episodes/190327?provider=server1");
assert.strictEqual(ep190327.status, 200);
assert(Array.isArray(ep190327.data.episodes) && ep190327.data.episodes.length === 1, `Expected 1 episode for ONA 1 (190327), got ${ep190327.data.episodes?.length}`);
pass("ONA 1 (190327) remains distinctly mapped with 1 episode (zero ONA1/ONA2 collision)");

// 3. Episode 1 sources on server1 (Anikoto direct/embed SUB + DUB) and server3/server7 embeds
const firstEpId = ep210482.data.episodes[0].id;
const srcS1 = await fetchJson(`/api/anime/sources/${encodeURIComponent(firstEpId)}?provider=server1&animeId=210482&episodeNumber=1&type=sub`);
assert.strictEqual(srcS1.status, 200);
assert(Array.isArray(srcS1.data.sources) && srcS1.data.sources.length >= 2, "Expected SUB and DUB sources for 210482 ep 1 on server1");
assert(srcS1.data.sources.some(s => s.quality === "SUB"), "Expected SUB source on server1");
assert(srcS1.data.sources.some(s => s.quality === "DUB"), "Expected DUB source on server1");
pass("Episode 1 of 210482 resolves both SUB and DUB streams on server1");

// Verify all embed servers server2..server9 resolve valid episode streams & respect SUB/DUB
for (const srv of ["server2", "server3", "server4", "server5", "server6", "server7", "server8", "server9"]) {
  const srvEps = await fetchJson(`/api/anime/episodes/210482?provider=${srv}`);
  assert.strictEqual(srvEps.status, 200, `${srv} episodes should return HTTP 200`);
  assert(srvEps.data.episodes.length >= 10, `${srv} should return episodes for 210482`);

  const subSrc = await fetchJson(`/api/anime/sources/210482-ep-2?provider=${srv}&animeId=210482&episodeNumber=2&type=sub`);
  assert.strictEqual(subSrc.status, 200, `${srv} SUB source should return 200`);
  assert(subSrc.data.embedUrl && !subSrc.data.embedUrl.includes("/210482/210482"), `${srv} must use episode 2, not AniList ID 210482 as episode number`);
  assert(subSrc.data.embedUrl.includes("/2") || subSrc.data.embedUrl.includes("episode=2"), `${srv} embedUrl must target episode 2 (${subSrc.data.embedUrl})`);

  const dubSrc = await fetchJson(`/api/anime/sources/210482-ep-2?provider=${srv}&animeId=210482&episodeNumber=2&type=dub`);
  assert.strictEqual(dubSrc.status, 200, `${srv} DUB source should return 200`);
}
pass("All embed servers (server2..server9) resolve episodes, SUB/DUB streams, and exact episodeNumber without ID collision");

// 4. Two additional anime titles (16498 Attack on Titan, 154587 Frieren)
for (const [label, aid, minEps] of [["Attack on Titan", 16498, 25], ["Frieren", 154587, 28]]) {
  const epRes = await fetchJson(`/api/anime/episodes/${aid}?provider=server1`);
  assert.strictEqual(epRes.status, 200, `${label} (${aid}) should return 200`);
  assert(epRes.data.episodes.length >= minEps, `${label} (${aid}) expected >= ${minEps} episodes, got ${epRes.data.episodes.length}`);
  const srcRes = await fetchJson(`/api/anime/sources/${encodeURIComponent(epRes.data.episodes[0].id)}?provider=server1&animeId=${aid}&episodeNumber=1&type=sub`);
  assert.strictEqual(srcRes.status, 200, `${label} (${aid}) episode 1 source should return 200`);
  assert(srcRes.data.sources?.length > 0, `${label} (${aid}) must have sources`);
  pass(`Verified anime ${aid} (${label}): ${epRes.data.episodes.length} episodes and playable episode 1 source`);
}

// 5. Invalid/unavailable provider returns clean HTTP 400 provider error (not confused with network error)
const badSrv = await fetchJson("/api/anime/episodes/210482?provider=nonexistent_server");
assert.strictEqual(badSrv.status, 400);
assert.strictEqual(badSrv.data.success, false);
assert.strictEqual(badSrv.data.errorType, "invalid_provider");
assert(badSrv.data.error.includes("Unknown server"));
pass("Unavailable/invalid provider returns structured HTTP 400 JSON error (errorType: invalid_provider)");

// 6. Unreleased anime check from AniList upcoming list does not fabricate 12 placeholder episodes
const upcoming = await fetchJson("/api/anime/upcoming?page=1");
const nyRel = (upcoming.data?.results || []).find(a => a.status === "NOT_YET_RELEASED");
if (nyRel) {
  const nyEps = await fetchJson(`/api/anime/episodes/${nyRel.id}?provider=server3`);
  assert.strictEqual(nyEps.status, 200);
  assert.strictEqual(nyEps.data.episodes.length, 0, `NOT_YET_RELEASED anime ${nyRel.id} must have 0 episodes (not fabricated 12)`);
  pass(`NOT_YET_RELEASED anime (${nyRel.id}: ${nyRel.title}) honestly returns 0 episodes instead of fabricated placeholders`);
} else {
  const details404 = await fetchJson("/api/anime/episodes/999999999?provider=server3");
  assert.strictEqual(details404.status, 404);
  pass("Non-existent anime ID returns clean HTTP 404 JSON error");
}

// 7. Frontend error separation check
const appJs = fs.readFileSync("../streamx-v2/js/app.js", "utf8");
assert(appJs.includes("_fetchAnimeJsonWithFailover"), "app.js must separate HTTP provider errors from transport/network errors");
assert(appJs.includes("result.networkError"), "app.js must only throw connection error on true networkError");
pass("Frontend error separation helper verified in streamx-v2/js/app.js");

console.log("\n==========================================================================");
console.log(`   All ${passed}/${passed} Anime Episode Service Regression Assertions PASSED!`);
console.log("==========================================================================");
