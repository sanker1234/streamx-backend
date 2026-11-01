// streamx-backend/providers/extensionSystem/CuratedOpenMediaCatalogue.js
/**
 * Curated Open Media Catalogue (Development and Testing Fixture)
 * Kept strictly isolated from production dynamic source resolution.
 */
export const CURATED_OPEN_MEDIA_CATALOGUE = {
  // Night of the Living Dead (1968) - Public Domain (TMDB: 10331)
  "10331": {
    title: "Night of the Living Dead",
    year: 1968,
    url: "https://archive.org/download/NightOfTheLivingDeadPKG2/Night%20of%20the%20Living%20Dead%20PKG-2.mp4",
    type: "mp4",
    subtitles: [
      {
        label: "English (SDH)",
        srclang: "en",
        src: "https://raw.githubusercontent.com/brenopolanski/html5-video-webvtt-example/master/subtitles/subtitles-en.vtt",
        default: true
      }
    ]
  },
  // Charade (1963) - Public Domain (TMDB: 4803)
  "4803": {
    title: "Charade",
    year: 1963,
    url: "https://archive.org/download/Charade_1953/CHARADE_1953.mp4",
    type: "mp4",
    subtitles: [
      {
        label: "English",
        srclang: "en",
        src: "https://archive.org/download/Charade_1953/CHARADE_1953.en.vtt",
        default: true
      }
    ]
  },
  // The General (1926) - Public Domain (TMDB: 961)
  "961": {
    title: "The General",
    year: 1926,
    url: "https://archive.org/download/The_General_Buster_Keaton/The_General.mp4",
    type: "mp4",
    subtitles: []
  }
};
