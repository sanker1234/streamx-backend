// streamx-backend/providers/extensionSystem/EmbedProviderAdapter.js
import { ExtensionProvider } from "./ExtensionContract.js";
import { createNormalizedPlaybackResult, PlaybackType, ContentType } from "./NormalizedPlaybackSchema.js";

/**
 * Adapter that wraps existing embed/iframe streaming providers into the ExtensionProvider contract.
 * Preserves existing iframe playback functionality while normalising responses and security attributes.
 */
export class EmbedProviderAdapter extends ExtensionProvider {
  /**
   * @param {Object} config
   * @param {string} config.id - Provider key
   * @param {string} config.name - Display name
   * @param {string} [config.description] - Description
   * @param {Function} config.urlGenerator - Function (mediaType, id, season, episode, options) => embedUrl
   * @param {string} [config.sandboxPolicy=null] - Allowed sandbox attribute value
   * @param {boolean} [config.hasIntrusiveAds=false] - Whether provider uses popunders
   * @param {Object} [config.capabilities] - Extra capabilities (autoNext, postMessage, etc.)
   */
  constructor({
    id,
    name,
    version = "1.0.0",
    description = "",
    urlGenerator,
    sandboxPolicy = null,
    hasIntrusiveAds = false,
    capabilities = {},
    enabled = true
  }) {
    super({
      id,
      name,
      version,
      description,
      supportedTypes: [ContentType.MOVIE, ContentType.TV],
      timeoutMs: 4000,
      enabled
    });

    if (typeof urlGenerator !== "function") {
      throw new Error(`urlGenerator function required for EmbedProviderAdapter '${id}'`);
    }

    this.urlGenerator = urlGenerator;
    this.sandboxPolicy = sandboxPolicy;
    this.hasIntrusiveAds = hasIntrusiveAds;
    this.adapterCapabilities = capabilities;
  }

  async resolveSources(id, options = {}) {
    return this.executeWithTimeout(async () => {
      const mediaType = options.mediaType || "movie";
      const season = options.season || 1;
      const episode = options.episode || 1;

      const embedUrl = this.urlGenerator(mediaType, id, season, episode, options);

      return createNormalizedPlaybackResult({
        providerId: this.id,
        playbackType: PlaybackType.EMBED,
        mediaId: id,
        title: `${this.name} (${id})`,
        season: mediaType === "tv" ? season : null,
        episode: mediaType === "tv" ? episode : null,
        sources: [],
        subtitles: [],
        audioTracks: [],
        refererRequired: false,
        embedUrl,
        sandboxPolicy: this.sandboxPolicy,
        capabilities: {
          supportsQualitySelection: false,
          supportsAudioSelection: false,
          supportsSubtitles: false,
          supportsDirectPlayback: false,
          supportsEmbedPlayback: true,
          hasIntrusiveAds: this.hasIntrusiveAds,
          ...this.adapterCapabilities
        }
      });
    });
  }

  async checkHealth() {
    const start = Date.now();
    try {
      // Embed providers generate dynamic URLs synchronously; health is verified by network checks
      return {
        ok: true,
        latencyMs: Date.now() - start,
        message: "Embed endpoint configured"
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        message: err.message
      };
    }
  }
}
