// streamx-backend/test_languagefiles_engine.js
//
// Regression suite for providers/streamEngine/LanguageFilesStreamEngine.js —
// the Multi-Language Files engine (movie vault directory search). All upstream
// calls are injected via _setLanguageFilesFetchOverride; the live file server
// is never contacted (deterministic, no network in CI).

import { languageFilesStreamEngineResolver as engine, _setLanguageFilesFetchOverride, _resetLanguageFilesFetchOverride, _resetLanguageFilesCache } from "./providers/streamEngine/LanguageFilesStreamEngine.js";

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

const A = "https://a.111477.xyz";
const P = "https://p.111477.xyz";

const INDEX_HTML = [
  `<a href="${A}/movies/">../</a>`,
  `<a href="${A}/movies/RRR%20%282022%29/">RRR (2022)</a>`,
  `<a href="${A}/movies/Pushpa%202%20-%20The%20Rule%20%282024%29/">Pushpa 2 - The Rule (2024)</a>`,
  `<a href="${A}/movies/Pushpa%202%20The%20Rule%20%282025%29/">Pushpa 2 The Rule (2025)</a>`,
  `<a href="${A}/movies/Interstellar%20%282014%29/">Interstellar (2014)</a>`,
].join("\n");

const LISTING = {
  "RRR (2022)": [
    "RRR.2022.1080p.Telugu.AV1.DDP.Atmos-unplayable.mkv",
    "RRR.2022.1080p.Telugu.WEBRip.DDP5.1.Atmos.x264-SMURF.mkv",
    "RRR.2022.2160p.Hindi.WEB-DL.H.264.SDR.DDP5.1-NbT.mkv",
    "RRR.Rise.Roar.Revolt.2022.IMAX.UHD.BluRay.1080p.Multi.DD.Atmos.5.1.HDR10.x265-SM737.mkv",
  ],
  "Pushpa 2 - The Rule (2024)": [
    "Pushpa.The.Rule.Part.2.Tamil.2024.1080p.WEB-DL.AAC2.0.H.264-HDRush.mkv",
  ],
  "Pushpa 2 The Rule (2025)": [
    "Pushpa.2.The.Rule.2025.2160p.NF.WEB-DL.Bengali.DDP5.1.HEVC-V.mkv",
    "Pushpa.2.The.Rule.2025.2160p.NF.WEB-DL.Kannada.DDP5.1.HEVC-V.mkv",
  ],
  "Interstellar (2014)": [],
};

function listing(prefix, files) {
  return files.map((f) => `<a href="${prefix}${encodeURIComponent(f)}">${f}</a>`).join("\n");
}

function installOverride() {
  _setLanguageFilesFetchOverride(async (url) => {
    if (url === `${A}/movies/`) return INDEX_HTML;
    for (const [dir, files] of Object.entries(LISTING)) {
      // The engine encodes the directory (encodeURI of the decoded href);
      // decode both back to the canonical decoded form for matching.
      const encoded = encodeURI(`/movies/${dir}`);
      if (url === `${A}${encoded}` || url.startsWith(`${A}${encoded}`)) {
        return listing(encoded, files);
      }
    }
    return null; // every miss → UPSTREAM_ERROR → honest fail card
  });
}

async function scenario(name, fn) {
  console.log(`\n${name}`);
  _setLanguageFilesFetchOverride(null);
  _resetLanguageFilesCache();
  installOverride();
  try {
    await fn();
  } catch (err) {
    failed++;
    failures.push(`${name} (suite crashed: ${err.message})`);
    console.log(`  ❌ SUITE CRASH: ${err.message}`);
  }
  _setLanguageFilesFetchOverride(null);
  _resetLanguageFilesCache();
}

// ── 1. Multi-language resolve: RRR surfaces Telugu + Hindi + Multi ──────────
await scenario("1. RRR resolves one file per language (Telugu/Hindi/Multi), Multi first", async () => {
  const res = await engine.resolveSources("579974", { mediaType: "movie", title: "RRR" });
  ok(res.success === true && res.playbackType === "direct", "resolve success, DIRECT");
  ok(res.sources.length === 3, `one file per language emitted (got ${res.sources.length})`);
  ok(res.sources[0].language === "Multi", "Multi-audio NF release surfaces first");
  const langs = res.sources.map((s) => s.language).sort();
  ok(JSON.stringify(langs) === JSON.stringify(["Hindi", "Multi", "Telugu"]), `languages = ${JSON.stringify(langs)}`);
  ok(res.sources.every((s) => s.url.startsWith(`${P}/bulk?u=`)), "all sources are vault /bulk relay envelopes");
  ok(res.sources.some((s) => s.url.includes(encodeURIComponent("RRR.2022.1080p.Telugu.WEBRip"))), "Telugu x264 file present");
  ok(res.sources.every((s) => s.requiresProxy === false), "won't route through the server proxy (CF blocks server-side reads; browser plays directly)");
  ok(res.sources.some((s) => s.quality === "1080p"), "playability score picked the Telugu 1080p x264 (not the AV1 unplayable)");
});

// ── 2. Title token matching tolerates separators/variants ───────────────────
await scenario("2. 'Pushpa 2 - The Rule' matches both vault dirs, Tamil + Bengali/Kannada labelled", async () => {
  const res = await engine.resolveSources("857598", { mediaType: "movie", title: "Pushpa 2 - The Rule" });
  ok(res.success === true, "resolve success");
  const langs = res.sources.map((s) => s.language).join(",");
  ok(langs.includes("Tamil") && langs.includes("Bengali") && langs.includes("Kannada"), `language labels include Tamil/Bengali/Kannada (${langs})`);
});

// ── 3. Honest miss when the vault has no matching directory ─────────────────
await scenario("3. Unknown title shapes the honest NO_DIRECT_SOURCE card", async () => {
  const res = await engine.resolveSources("42", { mediaType: "movie", title: "Nonexistent Movie 1899" });
  ok(res.success === false && res.error === "NO_DIRECT_SOURCE", "honest failure");
  ok(Array.isArray(res.availableEmbedProviders) && res.availableEmbedProviders.length > 0, "embed partners grid preserved");
});

// ── 4. TV requests are hard-refused (identity rule) ─────────────────────────
await scenario("4. TV request is an UNSUPPORTED_MEDIA_TYPE hard error", async () => {
  let threw = null;
  try {
    await engine.resolveSources("1396", { mediaType: "tv", season: 1, episode: 1, title: "Breaking Bad" });
  } catch (err) {
    threw = err;
  }
  ok(threw && threw.code === "UNSUPPORTED_MEDIA_TYPE", "TV never reaches vault dirs (no substitute content)");
});

// ── 5. Missing title is an honest miss, not a crash ─────────────────────────
await scenario("5. Missing title yields the honest miss card", async () => {
  const res = await engine.resolveSources("579974", { mediaType: "movie" });
  ok(res.success === false && res.error === "NO_DIRECT_SOURCE", "missing title → honest miss card");
});

// ── 6. Upstream outage shapes an honest card (idle override) ────────────────
await scenario("6. Vault unreachable yields the honest fail card", async () => {
  _setLanguageFilesFetchOverride(async () => null);
  const res = await engine.resolveSources("579974", { mediaType: "movie", title: "RRR" });
  ok(res.success === false && res.error === "NO_DIRECT_SOURCE", "upstream outage → honest miss (no silent 500)");
});

// ── 7. Unlabeled file keeps language null (never fabricated) ────────────────
await scenario("7. Unlabeled file language stays null", async () => {
  _setLanguageFilesFetchOverride(async (url) => {
    if (url === `${A}/movies/`) return INDEX_HTML;
    if (url.startsWith(`${A}${encodeURI("/movies/RRR (2022)")}`)) {
      return listing(encodeURI("/movies/RRR (2022)/"), ["RRR.2022.1080p.Anonymous.Release.mkv"]);
    }
    return null;
  });
  const res = await engine.resolveSources("579974", { mediaType: "movie", title: "RRR" });
  ok(res.success === true && res.sources.length === 1, "single unlabeled source emitted");
  ok(res.sources[0].language === null, "unlabeled file → language null");
});

// ── 8. Single-token titles never match unrelated single-token dirs ───────────
// Live regression: on the real vault index, "RRR" once resolved '71 (2014)'
// (one token, same token count) before the containsAll gate.
await scenario("8. Single-token title ignores unrelated single-token dirs", async () => {
  _setLanguageFilesFetchOverride(async (url) => {
    if (url === `${A}/movies/`) {
      return [
        `<a href="${A}/movies/%2771%20%282014%29/">&#39;71 (2014)</a>`,
        `<a href="${A}/movies/Xanadu%20%281980%29/">Xanadu (1980)</a>`,
        `<a href="${A}/movies/Jaws%20%281975%29/">Jaws (1975)</a>`,
        `<a href="${A}/movies/RRR%20%282022%29/">RRR (2022)</a>`,
      ].join("\n");
    }
    if (url.startsWith(`${A}${encodeURI("/movies/RRR (2022)")}`)) {
      return listing(encodeURI("/movies/RRR (2022)/"), ["RRR.2022.1080p.Telugu.WEBRip.x264-SMURF.mkv"]);
    }
    return null; // every wrong dir would otherwise "resolve" as a junk single file
  });
  const res = await engine.resolveSources("579974", { mediaType: "movie", title: "RRR" });
  ok(res.success === true, "RRR resolves against its own directory only");
  ok(res.sources.length === 1 && res.sources[0].language === "Telugu", "only the true RRR file is served");
  ok(!res.sources.some((s) => s.url.includes("71")), "'71 (2014)' never leaks into the source list");
});

// ── 9. Release-year gate: shared-token dirs of OTHER movies never mix in ─────
// Live regression: 801688 (Black Panther: Wakanda Forever, 2022) once pulled
// the "Black Panther (2018)" dir alongside its own (both contain all title
// tokens) — a content-identity violation.
await scenario("9. Year gate keeps 'Black Panther' (2018) out of a 2022 Wakanda Forever request", async () => {
  _setLanguageFilesFetchOverride(async (url) => {
    if (url === `${A}/movies/`) {
      return [
        `<a href="${A}/movies/Black%20Panther%20%282018%29/">Black Panther (2018)</a>`,
        `<a href="${A}/movies/Black%20Panther%20-%20Wakanda%20Forever%20%282022%29/">Black Panther - Wakanda Forever (2022)</a>`,
      ].join("\n");
    }
    if (url.startsWith(`${A}${encodeURI("/movies/Black Panther - Wakanda Forever (2022)")}`)) {
      return listing(encodeURI("/movies/Black Panther - Wakanda Forever (2022)/"), ["Black.Panther.Wakanda.Forever.2022.1080p.NF.WEB-DL.Multi.DDP5.1.HEVC.mkv"]);
    }
    if (url.startsWith(`${A}${encodeURI("/movies/Black Panther (2018)")}`)) {
      return listing(encodeURI("/movies/Black Panther (2018)/"), ["Black.Panther.2018.1080p.BluRay.H264.AC3.DD5.1.mkv"]);
    }
    return null;
  });
  const res = await engine.resolveSources("801688", { mediaType: "movie", title: "Black Panther", year: "2022" });
  ok(res.success === true, "resolve succeeds with the year gate");
  ok(res.sources.length >= 1 && res.sources.every((s) => s.url.includes("Wakanda")), "only the same-year vault dir contributes files");
  ok(!res.sources.some((s) => s.url.includes("2018")), "the 2018 dir is excluded (no cross-movie files)");
  // No year → old token-only behaviour (both dirs, as before).
  const resNoYear = await engine.resolveSources("801688", { mediaType: "movie", title: "Black Panther", forceRefresh: true });
  ok(resNoYear.success === true && resNoYear.sources.length === 2, "without a year both dirs still surface (backward compatible)");
});

// ── 9b. ±1-year slop: TMDB release year vs vault distribution year ───────────
// Pushpa 2: TMDB release 2024, the vault's Bengali/Kannada/Multi dirs say
// "(2025)". Strict equality would drop the multi-language files.
await scenario("9b. ±1-year slop keeps distribution-year dir (TMDB 2024, vault 2025)", async () => {
  _setLanguageFilesFetchOverride(async (url) => {
    if (url === `${A}/movies/`) {
      return [
        `<a href="${A}/movies/Pushpa%202%20-%20The%20Rule%20%282024%29/">Pushpa 2 - The Rule (2024)</a>`,
        `<a href="${A}/movies/Pushpa%202%20The%20Rule%20%282025%29/">Pushpa 2 The Rule (2025)</a>`,
        `<a href="${A}/movies/Pushpa%20-%20The%20Rise%20%282021%29/">Pushpa - The Rise (2021)</a>`,
      ].join("\n");
    }
    if (url.startsWith(`${A}${encodeURI("/movies/Pushpa 2 - The Rule (2024)")}`)) {
      return listing(encodeURI("/movies/Pushpa 2 - The Rule (2024)/"), ["Pushpa.The.Rule.Part.2.Tamil.2024.1080p.WEB-DL.AAC2.0.H.264-HDRush.mkv"]);
    }
    if (url.startsWith(`${A}${encodeURI("/movies/Pushpa 2 The Rule (2025)")}`)) {
      return listing(encodeURI("/movies/Pushpa 2 The Rule (2025)/"), ["Pushpa.2.The.Rule.2025.2160p.NF.WEB-DL.Bengali.DDP5.1.HEVC.mkv"]);
    }
    return null;
  });
  const res = await engine.resolveSources("857598", { mediaType: "movie", title: "Pushpa 2 - The Rule", year: "2024" });
  ok(res.success === true, "resolve succeeds");
  ok(res.sources.some((s) => s.language === "Tamil"), "same-year (2024) dir contributes");
  ok(res.sources.some((s) => s.language === "Bengali"), "+1-year distribution dir (2025) still contributes the multi-language file");
  ok(!res.sources.some((s) => s.url.includes("Rise")), "unrelated earlier instalment (2021, 3 years off) excluded");
});

// ── 9c. Preferred-language two-phase ordering (Cinephage pattern) ────────────
// Popular sites order per-language sources so the user's audio language is
// tried FIRST, before "Multi" and other languages. lang=hin (ISO) or a name.
await scenario("9c. lang=hin orders Hindi sources before Multi/others", async () => {
  _setLanguageFilesFetchOverride(async (url) => {
    if (url === `${A}/movies/`) {
      return [`<a href="${A}/movies/RRR%20%282022%29/">RRR (2022)</a>`].join("\n");
    }
    if (url.startsWith(`${A}${encodeURI("/movies/RRR (2022)")}`)) {
      return listing(encodeURI("/movies/RRR (2022)/"), [
        "RRR.Rise.Roar.Revolt.2022.1080p.Multi.HEVC.mkv",
        "RRR.2022.1080p.Telugu.WEBRip.H264.AAC.mkv",
        "RRR.2022.2160p.Hindi.WEB-DL.HEVC.mkv",
        "RRR.2022.1080p.AV1.DDP.Atmos.mkv",
      ]);
    }
    return null;
  });
  const res = await engine.resolveSources("579974", { mediaType: "movie", title: "RRR", year: "2022", lang: "hin" });
  ok(res.success === true, "resolve succeeds with preferred language");
  const langs = res.sources.map((s) => s.language || "Original");
  ok(langs[0] === "Hindi", `first source is the preferred language (got ${langs[0]})`);
  ok(langs.indexOf("Multi") > langs.indexOf("Hindi"), "matching language outranks Multi");
  // ISO-code-free name also matches; cache keys stay separate
  const res2 = await engine.resolveSources("579974", { mediaType: "movie", title: "RRR", year: "2022", lang: "telugu", forceRefresh: true });
  const langs2 = res2.sources.map((s) => s.language || "Original");
  ok(langs2[0] === "Telugu", `lang accepts language names too (got ${langs2[0]})`);
  // No preference → classic order (Multi first)
  const res3 = await engine.resolveSources("579974", { mediaType: "movie", title: "RRR", year: "2022", forceRefresh: true });
  const langs3 = res3.sources.map((s) => s.language || "Original");
  ok(langs3[0] === "Multi", "without preference Multi stays first (backward compatible)");
});

// ── 9d. Optional user-deployed relay worker (STREAMX_VAULT_WORKER_RELAY) ─────
// When set, source URLs mint through OUR CF worker (the embed sites' pattern)
// instead of the CF-gated vault relay. Honest: the worker must be deployed by
// the user (needs a Cloudflare account); the suite only verifies URL minting.
await scenario("9d. STREAMX_VAULT_WORKER_RELAY rewrites source URLs to the worker", async () => {
  process.env.STREAMX_VAULT_WORKER_RELAY = "https://cinejoy-vault-relay.example.workers.dev";
  try {
    _setLanguageFilesFetchOverride(async (url) => {
      if (url === `${A}/movies/`) {
        return [`<a href="${A}/movies/RRR%20%282022%29/">RRR (2022)</a>`].join("\n");
      }
      if (url.startsWith(`${A}${encodeURI("/movies/RRR (2022)")}`)) {
        return listing(encodeURI("/movies/RRR (2022)/"), ["RRR.2022.1080p.Telugu.WEBRip.x264.AAC.mkv"]);
      }
      return null;
    });
    const res = await engine.resolveSources("579974", { mediaType: "movie", title: "RRR", year: "2022", forceRefresh: true });
    ok(res.success === true, "resolve succeeds");
    ok(res.sources.every((s) => s.url.startsWith("https://cinejoy-vault-relay.example.workers.dev/relay?u=")), "every source URL routes through the user's worker /relay");
    const u = res.sources[0].url.split("u=")[1] || "";
    ok(decodeURIComponent(u).includes("a.111477.xyz/movies/"), "carries the vault file URL in ?u=");
    ok(res.sources.every((s) => s.requiresProxy === false), "still browser-direct (worker is CORS-open)");
  } finally {
    delete process.env.STREAMX_VAULT_WORKER_RELAY;
  }
});

// ── Report ───────────────────────────────────────────────────────────────────
console.log(`\n━━━ Language Files engine regression: ${passed} passed, ${failed} failed ━━━`);
if (failed > 0) {
  console.log("Failures:");
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
