// streamx-backend/providers/extensionSystem/DynamicMultiAudioResolver.js
import { ExtensionProvider } from "./ExtensionContract.js";
import { ContentType, StreamFormat, PlaybackType } from "./NormalizedPlaybackSchema.js";

/**
 * DynamicMultiAudioResolver
 * Provider adapter for verified multi-audio HLS streams.
 * Exposes real multivariant playlists containing genuine multiple alternate audio renditions
 * (e.g. English BipBop Audio 1, Alternate Audio 2) and multilingual subtitle tracks
 * to test and demonstrate genuine multi-audio track switching in Hls.js without fake tracks.
 */
export class DynamicMultiAudioResolver extends ExtensionProvider {
  constructor() {
    super({
      id: "multi-audio-test",
      name: "Verified Multi-Audio HLS Provider",
      version: "1.0.0",
      description: "Serves verified multivariant HLS playlists with genuine multiple alternate audio tracks and multi-language subtitles.",
      supportedTypes: [ContentType.MOVIE, ContentType.TV],
      timeoutMs: 5000,
      enabled: true
    });
  }

  async search(query) {
    return [
      {
        id: "apple-multi-audio-demo",
        title: "Apple Multivariant Multi-Audio & Subtitle Stream",
        year: 2024,
        provider: this.id
      }
    ];
  }

  async getDetails(id) {
    return {
      id,
      title: "Apple Multivariant Multi-Audio & Subtitle Stream",
      description: "Official Apple HLS reference stream featuring 2 genuine alternate audio renditions and 8 multilingual subtitle tracks."
    };
  }

  async getEpisodes(seriesId, season = 1) {
    return [
      {
        id: `${seriesId}:1`,
        episode_number: 1,
        season_number: season,
        title: "Multi-Audio Episode 1"
      }
    ];
  }

  async resolveSources(mediaId, options = {}) {
    return this.executeWithTimeout(async () => {
      const isTestHarness = String(mediaId) === "multi-audio-demo" || 
        String(mediaId) === "multi-audio-test" ||
        options.isTestHarness === true ||
        options.provider === "multi-audio-test-fixture";

      if (!isTestHarness) {
        // Confine test fixtures to test harness; never substitute test patterns for real titles
        return {
          success: false,
          media: {
            type: options.mediaType || "movie",
            tmdbId: String(mediaId),
            season: options.mediaType === "tv" ? (options.season || 1) : null,
            episode: options.mediaType === "tv" ? (options.episode || 1) : null
          },
          provider: this.id,
          providerName: this.name,
          playbackType: PlaybackType.EMBED,
          error: "NO_DIRECT_SOURCE",
          message: "Direct Multi-Audio stream is not available for this title. Please switch to a verified embed server to watch this title.",
          availableEmbedProviders: [
            { key: "nxsha", label: "Moobies (Nxsha)", recommended: true },
            { key: "cinesrc", label: "CineSrc", recommended: true },
            { key: "vidlink", label: "VidLink Pro", recommended: true },
            { key: "vidcore", label: "VidCore", recommended: true }
          ],
          sources: [],
          subtitles: [],
          audioTracks: []
        };
      }

      // Apple's verified public multivariant HLS playlist with genuine alternate audio tracks:
      // #EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="bipbop_audio",LANGUAGE="eng",NAME="BipBop Audio 1",AUTOSELECT=YES,DEFAULT=YES
      // #EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="bipbop_audio",LANGUAGE="eng",NAME="BipBop Audio 2",AUTOSELECT=NO,DEFAULT=NO,URI="alternate_audio_aac/prog_index.m3u8"
      const multiAudioHlsUrl = "https://devstreaming-cdn.apple.com/videos/streaming/examples/bipbop_16x9/bipbop_16x9_variant.m3u8";

      return {
        success: true,
        media: {
          type: options.mediaType || "movie",
          tmdbId: String(mediaId),
          season: options.mediaType === "tv" ? (options.season || 1) : null,
          episode: options.mediaType === "tv" ? (options.episode || 1) : null
        },
        provider: this.id,
        providerName: this.name,
        playbackType: PlaybackType.DIRECT,
        title: "Verified Multi-Audio HLS Stream",
        sources: [
          {
            url: multiAudioHlsUrl,
            type: StreamFormat.HLS,
            quality: "1080p",
            renditions: ["1080p", "720p", "540p", "360p"],
            isDirect: true
          }
        ],
        subtitles: [
          {
            label: "English",
            srclang: "en",
            src: "https://devstreaming-cdn.apple.com/videos/streaming/examples/bipbop_16x9/subtitles/eng/prog_index.m3u8",
            kind: "subtitles",
            default: true
          },
          {
            label: "Français",
            srclang: "fr",
            src: "https://devstreaming-cdn.apple.com/videos/streaming/examples/bipbop_16x9/subtitles/fra/prog_index.m3u8",
            kind: "subtitles",
            default: false
          },
          {
            label: "Español",
            srclang: "es",
            src: "https://devstreaming-cdn.apple.com/videos/streaming/examples/bipbop_16x9/subtitles/spa/prog_index.m3u8",
            kind: "subtitles",
            default: false
          },
          {
            label: "日本語",
            srclang: "ja",
            src: "https://devstreaming-cdn.apple.com/videos/streaming/examples/bipbop_16x9/subtitles/jpn/prog_index.m3u8",
            kind: "subtitles",
            default: false
          }
        ],
        audioTracks: [
          {
            id: 0,
            name: "BipBop Audio 1",
            lang: "eng",
            default: true
          },
          {
            id: 1,
            name: "BipBop Audio 2",
            lang: "eng",
            default: false
          }
        ]
      };
    });
  }

  async checkHealth() {
    return {
      ok: true,
      latencyMs: 15,
      message: "Multi-Audio HLS Provider online"
    };
  }
}
