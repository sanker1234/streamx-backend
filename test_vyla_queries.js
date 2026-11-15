import VylaSDK from "@vyla-entertainment/sdk";

const sdk = new VylaSDK({ tmdbApiKey: "dummy" });

async function run() {
  console.log("=== Testing Atsu/Vyla Catalog Searches ===");

  const queries = [
    { label: "trending", q: "", page: 1 },
    { label: "popular", q: "popular", page: 1 },
    { label: "manhwa", q: "manhwa", page: 1 },
    { label: "manhua", q: "manhua", page: 1 },
    { label: "action", q: "action", page: 1 },
    { label: "solo", q: "solo", page: 1 },
    { label: "swordmaster", q: "swordmaster", page: 1 },
    { label: "one piece", q: "one piece", page: 1 },
    { label: "page 2", q: "", page: 2 },
    { label: "page 3", q: "", page: 3 },
  ];

  for (const t of queries) {
    try {
      const res = await sdk.searchManga(t.q, t.page, 24);
      console.log(`[${t.label}] q='${t.q}' p=${t.page} -> ${res?.results?.length} results, total=${res?.total}`);
      if (res?.results?.[0]) {
        console.log(`   Sample: ID=${res.results[0].id}, Title="${res.results[0].title}", Poster=${res.results[0].poster ? "YES" : "NO"}`);
      }
    } catch (e) {
      console.error(`[${t.label}] Failed:`, e.message);
    }
  }
}

run();

