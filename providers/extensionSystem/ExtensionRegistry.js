// streamx-backend/providers/extensionSystem/ExtensionRegistry.js
import { EXTENSION_API_VERSION, PlaybackType } from "./NormalizedPlaybackSchema.js";
import { EmbedProviderAdapter } from "./EmbedProviderAdapter.js";

export class ExtensionError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = "ExtensionError";
    this.code = code;
    this.details = details;
  }
}

/**
 * ExtensionRegistry — Single Playback Provider Architecture: NXsha
 * Sole Authoritative Streaming Provider: NXsha (web.nxsha.app/embed)
 */
export class ExtensionRegistry {
  constructor() {
    this.extensions = new Map();
    this.priorityOrder = [];
  }

  /**
   * Register an extension instance.
   */
  register(extension, priorityIndex = -1) {
    if (!extension || !extension.id) {
      throw new ExtensionError("INVALID_REGISTRATION", "Extension instance must have an 'id'");
    }

    if (!extension.isCompatible(EXTENSION_API_VERSION)) {
      console.warn(`[ExtensionRegistry] Warning: Extension '${extension.id}' version ${extension.apiVersion} may be incompatible with system version ${EXTENSION_API_VERSION}`);
    }

    this.extensions.set(extension.id, extension);

    // Update priority list
    this.priorityOrder = this.priorityOrder.filter(id => id !== extension.id);
    if (priorityIndex >= 0 && priorityIndex < this.priorityOrder.length) {
      this.priorityOrder.splice(priorityIndex, 0, extension.id);
    } else {
      this.priorityOrder.push(extension.id);
    }

    console.log(`[ExtensionRegistry] Registered extension '${extension.id}' (${extension.name} v${extension.version})`);
    return this;
  }

  /**
   * Unregister an extension.
   */
  unregister(id) {
    const key = String(id || "").toLowerCase();
    this.extensions.delete(key);
    this.priorityOrder = this.priorityOrder.filter(x => x !== key);
  }

  /**
   * Enable or disable an extension.
   */
  setEnabled(id, enabled) {
    const ext = this.get(id);
    if (ext) {
      ext.enabled = Boolean(enabled);
      return ext.enabled;
    }
    throw new ExtensionError("NOT_FOUND", `Extension '${id}' not found`);
  }

  /**
   * Retrieve an extension by ID or alias.
   * Resolves exclusively to 'nxsha'.
   */
  get(id) {
    if (!id) return this.extensions.get("nxsha") || null;
    const key = String(id).toLowerCase();
    if (key === "nxsha" || key === "moobies" || key === "embed" || key === "default") {
      return this.extensions.get("nxsha") || null;
    }
    return this.extensions.get(key) || this.extensions.get("nxsha") || null;
  }

  /**
   * List all registered extensions with metadata.
   */
  list() {
    return this.priorityOrder.map(id => {
      const ext = this.extensions.get(id);
      return {
        id: ext.id,
        name: ext.name,
        version: ext.version,
        apiVersion: ext.apiVersion,
        description: ext.description,
        supportedTypes: ext.supportedTypes,
        enabled: ext.enabled,
        timeoutMs: ext.timeoutMs,
        lastHealthCheck: ext.lastHealthCheck
      };
    });
  }

  /**
   * Run health checks for all registered extensions.
   */
  async runAllHealthChecks() {
    const results = {};
    for (const [id, ext] of this.extensions.entries()) {
      if (!ext.enabled) {
        results[id] = { ok: false, message: "Disabled" };
        continue;
      }
      try {
        const health = await ext.checkHealth();
        ext.lastHealthCheck = { ...health, timestamp: new Date().toISOString() };
        results[id] = ext.lastHealthCheck;
      } catch (err) {
        ext.lastHealthCheck = { ok: false, latencyMs: 0, message: err.message, timestamp: new Date().toISOString() };
        results[id] = ext.lastHealthCheck;
      }
    }
    return results;
  }

  /**
   * Resolve playback sources via NXsha.
   */
  async resolvePlaybackWithFallback(preferredId, mediaId, options = {}) {
    const ext = this.get("nxsha");
    if (!ext || !ext.enabled) {
      throw new ExtensionError("PROVIDER_UNAVAILABLE", "NXsha provider is not registered or not enabled");
    }

    console.log(`[ExtensionRegistry] Resolving '${options.mediaType || "movie"}:${mediaId}' via NXsha...`);
    const result = await ext.resolveSources(mediaId, options);
    return {
      success: true,
      providerId: ext.id,
      providerName: ext.name,
      playbackType: PlaybackType.EMBED,
      data: result,
    };
  }
}

// Global Singleton Instance
export const extensionRegistry = new ExtensionRegistry();

// ── SOLE REGISTERED PROVIDER: NXSHA ──────────────────────────────────────────
// Verified Embed Player with mandatory disable_app_ad=true and custom color=%23EBEAE6
extensionRegistry.register(new EmbedProviderAdapter({
  id: "nxsha",
  name: "NXsha",
  description: "NXsha embed player with multi-language audio and subtitle support.",
  urlGenerator: (mediaType, id, season, episode, options = {}) => {
    const params = new URLSearchParams({
      disable_app_ad: "true",
      color: "#EBEAE6" // Automatically encodes to color=%23EBEAE6
    });

    // Language code normalizer for ISO 639-1
    const langMap = {
      te: "te", telugu: "te",
      hi: "hi", hindi: "hi",
      ta: "ta", tamil: "ta",
      kn: "kn", kannada: "kn",
      ml: "ml", malayalam: "ml",
      en: "en", english: "en",
      es: "es", spanish: "es",
      fr: "fr", french: "fr"
    };
    if (options.lang) {
      const cleanLang = String(options.lang).trim().toLowerCase();
      const code = langMap[cleanLang] || (/^[a-z]{2}$/.test(cleanLang) ? cleanLang : null);
      if (code) params.set("lang", code);
    }

    if (options.sub) {
      const cleanSub = String(options.sub).trim().toLowerCase();
      const code = langMap[cleanSub] || (/^[a-z]{2}$/.test(cleanSub) ? cleanSub : null);
      if (code) params.set("sub", code);
    }

    if (options.server && options.server !== "auto") {
      params.set("server", options.server);
    }

    const qs = params.toString().replace(/%2523/g, "%23");
    return mediaType === "tv"
      ? `https://web.nxsha.app/embed/tv/${id}/${season || 1}/${episode || 1}?${qs}`
      : `https://web.nxsha.app/embed/movie/${id}?${qs}`;
  },
  sandboxPolicy: "allow-scripts allow-same-origin allow-forms",
  hasIntrusiveAds: false,
  capabilities: { postMessage: true, multiAudio: true, subtitles: true }
}), 0);
