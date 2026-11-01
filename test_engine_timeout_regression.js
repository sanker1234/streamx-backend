// streamx-backend/test_engine_timeout_regression.js
//
// Regression tests for the stalled-request fixes (2026-10):
//   1. MovieScraperEngine vault fetch must carry an AbortSignal budget and
//      surface a bounded, honest UPSTREAM_ERROR — never an unbounded hang
//      (live repro: a stalled vault socket once dragged a resolve past the
//      registry engine timeout while the client spun). Also proves a timed-out
//      vault call does NOT poison the resolve cache: an immediate retry
//      against a healthy upstream succeeds.
//   2. CineProEngine sidecar fetch must abandon hung sidecar scrapes after its
//      budget and produce the honest soft-miss NO_DIRECT_SOURCE card (never a
//      hard 500, never a multi-minute wait).
//
// Both suites stub globalThis.fetch with hanging promises; timeouts are
// injected via the STREAMX_VAULT_TIMEOUT_MS / STREAMX_CINEPRO_TIMEOUT_MS env
// overrides so the tests stay fast. Registry fallback behavior on a thrown
// engine error is covered in the existing registry suites.

import {
  movieScraperEngineResolver as vaultEngine,
  _setUpstreamCallerOverride,
} from "./providers/streamEngine/MovieScraperEngine.js";
import {
  cineProEngineResolver as cineproEngine,
  _setOmssClientOverride,
  _resetResolveCache,
} from "./providers/streamEngine/CineProEngine.js";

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

async function scenario(name, fn) {
  console.log(`\n${name}`);
  _setUpstreamCallerOverride(null);
  _setOmssClientOverride(null);
  try {
    await fn();
  } catch (err) {
    failed++;
    failures.push(`${name} (suite crashed: ${err.message})`);
    console.log(`  ❌ SUITE CRASH: ${err.message}`);
  }
  _setUpstreamCallerOverride(null);
  _setOmssClientOverride(null);
}

// Hung-fetch stub: mirrors a stalled upstream socket. Honors the caller's
// AbortSignal exactly like undici — aborting rejects with the signal reason.
function hangingFetchStub(accounting) {
  return async function stub(url, opts = {}) {
    accounting.calls.push({ url, hasSignal: Boolean(opts.signal) });
    return new Promise((_, reject) => {
      if (!opts.signal) return; // never resolves: the engine budget must abort it
      const bail = () => reject(opts.signal.reason || new DOMException("This operation was aborted", "AbortError"));
      if (opts.signal.aborted) return bail();
      opts.signal.addEventListener("abort", bail, { once: true });
    });
  };
}

const ORIGINAL_FETCH = globalThis.fetch;
const ORIGINAL_VAULT_ENV = process.env.STREAMX_VAULT_TIMEOUT_MS;
const ORIGINAL_CINEPRO_ENV = process.env.STREAMX_CINEPRO_TIMEOUT_MS;

// Minimal live-schema vault payload (same shape captured in
// test_movie_scraper_engine.js) for the retry-after-timeout scenario.
function vaultMoviePayload() {
  const q = (file) => ({
    type: "mp4",
    url: `https://bcdn.hakunaymatata.com/resource/h265/${file}.mp4?sign=fixture`,
    codecName: "hevc", size: "1", resourceId: `res-${file}`, se: 0, ep: 0,
  });
  return {
    stream: {
      type: "file",
      qualities: { "480": q("retry-480"), "360": q("retry-360") },
      captions: [],
      flags: ["cors-allowed"],
      TTL: 3600,
      deliveryType: "file",
    },
  };
}

// ── MovieScraperEngine: vault fetch must be bounded ────────────────────────
await scenario("Scenario: movie-scraper vault fetch timeout → honest bounded UPSTREAM_ERROR", async () => {
  process.env.STREAMX_VAULT_TIMEOUT_MS = "250"; // test budget (prod default 12000)
  const accounting = { calls: [] };
  globalThis.fetch = hangingFetchStub(accounting);

  let threw = null;
  const t0 = Date.now();
  try {
    await vaultEngine.resolveSources("579974", { mediaType: "movie", title: "RRR" });
  } catch (err) {
    threw = err;
  }
  const elapsed = Date.now() - t0;

  ok(threw !== null, "vault fetch hanging → resolve rejected (no silent hang)");
  if (threw) {
    ok(threw.code === "UPSTREAM_ERROR", `honest code UPSTREAM_ERROR (got: ${threw.code})`);
    ok(
      /did not answer within/.test(threw.message) && /579974/.test(threw.message),
      `error names the budget and the title (got: ${String(threw.message).slice(0, 120)})`
    );
  }
  ok(elapsed < 5000, `abort honored within the test budget (elapsed ${elapsed}ms, not 12s+)`);
  ok(accounting.calls.length === 1 && accounting.calls[0].hasSignal === true,
    "exactly one vault call, always carrying an AbortSignal");
});

await scenario("Scenario: vault timeout does NOT poison the resolve cache — retry succeeds", async () => {
  process.env.STREAMX_VAULT_TIMEOUT_MS = "250";
  const accounting = { calls: [] };
  globalThis.fetch = hangingFetchStub(accounting);
  try {
    await vaultEngine.resolveSources("99001", { mediaType: "movie", title: "FixTimeout" });
  } catch { /* expected */ }

  // Healthy upstream on the immediate retry (forceRefresh deliberately NOT
  // set — the regression is that a failed resolve was never cached).
  globalThis.fetch = async (url, opts) => {
    accounting.calls.push({ url, hasSignal: Boolean(opts?.signal) });
    return new Response(
      JSON.stringify(vaultMoviePayload()),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };
  const res = await vaultEngine.resolveSources("99001", { mediaType: "movie", title: "FixTimeout" });
  ok(res && res.success === true, "immediate retry (no forceRefresh) succeeded — timeout was not cached as a miss");
  ok(Array.isArray(res.sources) && res.sources.length >= 1, "retry returned direct sources");
  ok(accounting.calls.every(c => c.hasSignal), "retry fetch also carries an AbortSignal");
});

// ── CineProEngine: hung sidecar scrape → bounded honest miss ──────────────
await scenario("Scenario: CinePro sidecar scrape timeout → honest NO_DIRECT_SOURCE soft miss", async () => {
  process.env.STREAMX_CINEPRO_TIMEOUT_MS = "250"; // test budget (prod default 90000)
  _resetResolveCache();
  const accounting = { calls: [] };
  globalThis.fetch = hangingFetchStub(accounting);

  const t0 = Date.now();
  const res = await cineproEngine.resolveSources("1112426", { mediaType: "movie", title: "Stree 2" });
  const elapsed = Date.now() - t0;

  ok(res && res.success === false, "sidecar hung → honest success=false card (not a 500)");
  if (res) {
    ok(res.error === "NO_DIRECT_SOURCE", `honest error code (got: ${res.error})`);
    ok(Array.isArray(res.sources) && res.sources.length === 0, "no invented sources on timeout");
    ok(Array.isArray(res.availableEmbedProviders) && res.availableEmbedProviders.length > 0,
      "failure card still offers the embed-partner paths");
  }
  ok(elapsed < 10000, `both abort attempts honored fast (elapsed ${elapsed}ms, not 90s+×2)`);
  ok(accounting.calls.length >= 2 && accounting.calls.every(c => c.hasSignal),
    "sidecar was re-probed on attempt 2, every call carrying an AbortSignal");
});

// ── Cleanup ────────────────────────────────────────────────────────────────
globalThis.fetch = ORIGINAL_FETCH;
process.env.STREAMX_VAULT_TIMEOUT_MS = ORIGINAL_VAULT_ENV;
process.env.STREAMX_CINEPRO_TIMEOUT_MS = ORIGINAL_CINEPRO_ENV;
_setUpstreamCallerOverride(null);
_setOmssClientOverride(null);
_resetResolveCache();

console.log("\n=== Engine Timeout Regression Suite ===");
console.log(`Test Matrix Completed: ${passed} Passed, ${failed} Failed`);
if (failed > 0) {
  console.log("Failures:");
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
