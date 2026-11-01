// Minimal flat ESLint config for streamx-backend.
// Rationale: catch unused identifiers and misuse patterns without
// restructuring user-owned code. no-undef is disabled (Node ESM + dynamic
// imports make false positives costly; syntax errors still surface via
// node --check), so no external globals module is needed.
export default [
  {
    files: ["**/*.js", "**/*.mjs"],
    ignores: [
      "node_modules/**",
      "scratch/**",
      "research/**",
      // Vendored/minified files (not editable source; linting them only produces noise).
      "main.js", // 1-line minified bundle (~197KB)
      "secure-tgambp-7QDhTKTL.js", // 1-line minified bundle (~226KB)
      "providers/streamEngine/vidlink-wasm-script.js", // vendored wasm-adjacent script
    ],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
    },
    linterOptions: { reportUnusedDisableDirectives: "warn" },
    rules: {
      "no-unused-vars": ["warn", { argsIgnorePattern: "^_" }],
      "no-use-before-define": ["error", { functions: false, classes: true }],
      "no-async-promise-executor": "error",
      "no-sparse-arrays": "error",
      "no-template-curly-in-string": "warn",
      eqeqeq: ["warn", "smart"],
    },
  },
];
