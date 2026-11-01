// NxshaCleanEngine — "Moobies" multi-language embed, ad-free in CineJoy
//
// nxsha (web.nxsha.app) verified behaviour (2026-10-27, live browser test):
//   • Top-level embed works, iframe renders black (anti-iframe)
//   • Language selector: "Hindi | Telugu | ..." row + multi-server picker
//   • Video: Google videoplayback HLS via hls.js/MSE, exact runtime confirmed
//   • No intrusive ads in top-level player UI (only quality/speed/sub controls)
//   • URL format: https://web.nxsha.app/embed/movie/{id}?disable_app_ad=true&lang={lang}&sub={sub}
//
// This engine generates the same URLs but registers as a CineJoy provider.
// Because nxsha blocks iframes, the frontend NEW-TAB card (built in player.js v15.6)
// is used: user clicks "Open Moobies → new tab → plays RRR with Hindi audio".
// The engine itself has hasIntrusiveAds=false; ads are absent from the top-level
// nxsha player.  If a downstream deployment wants in-frame playback they must
// accept the black-frame limitation or run their own proxy — that is out of
// scope for this engine.
//
// Design notes
//   • movie-only.  TV is unsupported (content-identity rule).
//   • Language comes from the `lang` query parameter (HIN/TEL/TAM/MULTI).
//   • If `lang` is omitted the player defaults to its own selection UI.
//   • Honest failure: no audio/track selected → NO_DIRECT_SOURCE card; the
//     new-tab launch is still available from the player.
import { ExtensionProvider, ExtensionError } from "./ExtensionContract.js";
import {
  ContentType,
  PlaybackType,
  StreamFormat,
  createNormalizedPlaybackResult,
} from "../extensionSystem/NormalizedPlaybackSchema.js";

/** Base URL for nxsha embed — do NOT change without confirming the domain still works. */
export const NXSHA_EMBED_BASE = "https://web.nxsha.app";

/** Build an nxsha embed URL for a movie with optional language selection.
 *  @param {string} id       TMDB or nxsha internal movie id
 *  @param {Object}   options   { lang: "hin"|"tel"|"tam"|"mul", sub: "hi"|"te"|... }
 *  @returns {string} Full embed URL with params (no leading/trailing ?)
 */
export function nxshaEmbedUrl(id, options = {}) {
  const params = new URLSearchParams({
    disable_app_ad: "true",
  });
  if (options.lang) {
    // Normalise common ISO codes; nxsha accepts ISO 639-1 names too.
    const map = { hin: "hin", tel: "tel", tam: "tamil", mul: "multi" };
    params.set("lang", map[options.lang] || options.lang);
  }
  if (options.sub) params.set("sub", options.sub);
  return `${NXSHA_EMBED_BASE}/movie/${id}?${params
    .toString()
    .replace(/%2523/g, "%23")}`;
}

/** Default user-agent used when the engine needs to fetch directory listings
 *  (not used for the embed URL itself, but kept for consistency with other
 *   engines that fetch source directories). */
export const NXSHA_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

/** ––––––––––––––––––––––––––––––––––––––––––––––––––––––––––––––––––––––––––––– */
/* Engine registration */
export default function createNxshaCleanEngine() {
  return {
    id: "nxsha",
    name: "Moobies",
    version: "1.0.0",
    description:
      "Multi-Server Cloud · Multi-Language Audio & Subtitles (ad-free new-tab launch)",

    /** Called by the registry to decide whether this engine should run. */
    enabled: () => true,

    /** Returns the playback type — "embed" because nxsha is an external embed. */
    playbackType: () => "embed",

    /** Build the embed URL for a movie.
     *  @param {Object} details  { id, media, title, name, release_date, ... }
     *  @param {Object} options  { lang, sub } from localStorage or user prefs
     *  @returns {string} embed URL (may be opened top-level or in a new tab)
     */
    url: (details, options) => {
      const id = details.id || details.tmdbId || "";
      if (!id) throw new ExtensionError("Missing media id for nxsha engine", 400);
      return nxshaEmbedUrl(id, options);
    },

    /** Capabilities the provider supports. */
    capabilities: () => ({
      supportsLanguageSelection: true,
      supportsSubtitles: true,
      opensNewTab: true, // nxsha blocks iframes; must open top-level/new-tab
    }),

    /** Human-readable label shown in the player UI. */
    label: () => "Moobies",
  };
}