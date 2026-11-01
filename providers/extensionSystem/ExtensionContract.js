// streamx-backend/providers/extensionSystem/ExtensionContract.js
import { EXTENSION_API_VERSION, ContentType } from "./NormalizedPlaybackSchema.js";

export class ExtensionError extends Error {
  constructor(code, message, details = {}) {
    super(`[${code}] ${message}`);
    this.name = "ExtensionError";
    this.code = code;
    this.details = details;
    this.timestamp = new Date().toISOString();
  }
}

/**
 * Base abstract class for StreamX Extension Providers.
 * Inspired by CloudStream's MainAPI architecture.
 */
export class ExtensionProvider {
  /**
   * @param {Object} metadata
   * @param {string} metadata.id - Unique lowercase identifier (e.g. "verified-public", "nxsha")
   * @param {string} metadata.name - Display name of the extension
   * @param {string} [metadata.version="1.0.0"] - Semantic version string
   * @param {string} [metadata.description=""] - Description of the extension
   * @param {Array<string>} [metadata.supportedTypes] - ContentType values supported
   * @param {number} [metadata.timeoutMs=8000] - Request execution timeout in milliseconds
   * @param {boolean} [metadata.enabled=true] - Initial enabled state
   */
  constructor({
    id,
    name,
    version = "1.0.0",
    description = "",
    supportedTypes = [ContentType.MOVIE, ContentType.TV],
    timeoutMs = 8000,
    enabled = true
  }) {
    if (new.target === ExtensionProvider) {
      throw new TypeError("Cannot construct ExtensionProvider instances directly; please subclass.");
    }
    if (!id || typeof id !== "string") {
      throw new ExtensionError("INVALID_METADATA", "Extension 'id' must be a non-empty string");
    }
    if (!name || typeof name !== "string") {
      throw new ExtensionError("INVALID_METADATA", "Extension 'name' must be a non-empty string");
    }

    this.id = id.toLowerCase().trim();
    this.name = name;
    this.version = version;
    this.description = description;
    this.supportedTypes = supportedTypes;
    this.timeoutMs = timeoutMs;
    this.enabled = Boolean(enabled);
    this.apiVersion = EXTENSION_API_VERSION;
    this.lastHealthCheck = null;
  }

  /**
   * Check semantic compatibility with requested Extension API version.
   */
  isCompatible(targetApiVersion = EXTENSION_API_VERSION) {
    const [targetMajor] = targetApiVersion.split(".");
    const [myMajor] = this.apiVersion.split(".");
    return targetMajor === myMajor;
  }

  /**
   * Search catalog for matching content.
   * @param {string} query
   * @param {Object} [options]
   * @returns {Promise<Array<Object>>}
   */
  async search(query, options = {}) {
    return [];
  }

  /**
   * Fetch item details and metadata.
   * @param {string|number} id
   * @param {Object} [options]
   * @returns {Promise<Object>}
   */
  async getDetails(id, options = {}) {
    return { id, name: this.name };
  }

  /**
   * Fetch episodes for a series season.
   * @param {string|number} id
   * @param {number} season
   * @param {Object} [options]
   * @returns {Promise<Array<Object>>}
   */
  async getEpisodes(id, season = 1, options = {}) {
    return [];
  }

  /**
   * Resolve playback stream sources for media. Must return a NormalizedPlaybackResult.
   * @param {string|number} id
   * @param {Object} options
   * @param {string} options.mediaType - "movie" | "tv" | "anime"
   * @param {number} [options.season]
   * @param {number} [options.episode]
   * @returns {Promise<Object>}
   */
  async resolveSources(id, options = {}) {
    throw new ExtensionError("NOT_IMPLEMENTED", `resolveSources not implemented for provider '${this.id}'`);
  }

  /**
   * Health verification check.
   * @returns {Promise<{ ok: boolean, latencyMs: number, message?: string }>}
   */
  async checkHealth() {
    const start = Date.now();
    try {
      // Default ping implementation
      return {
        ok: true,
        latencyMs: Date.now() - start,
        message: "Healthy"
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        message: err.message
      };
    }
  }

  /**
   * Safely execute an asynchronous operation with strict timeout bounds.
   */
  async executeWithTimeout(fn, timeoutMs = this.timeoutMs) {
    let timer;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new ExtensionError("TIMEOUT", `Operation on provider '${this.id}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });

    try {
      const result = await Promise.race([fn(), timeoutPromise]);
      clearTimeout(timer);
      return result;
    } catch (err) {
      clearTimeout(timer);
      throw err;
    }
  }
}
