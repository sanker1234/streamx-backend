// streamx-backend/providers/streamEngine/wasmRequire.cjs
// Bridge that lets the ESM-based streamx-backend `import` the CJS
// dependencies required by the movie-scraper WASM engine
// (libsodium-wrappers + fs/path used directly by our adaptation layer).
"use strict";

const fs = require("fs");
const path = require("path");

function requireCjs(id) {
  return require(id);
}

module.exports = { require: requireCjs, fs, path };
