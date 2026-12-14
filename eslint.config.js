import zotero from "@zotero-plugin/eslint-config";

export default zotero({
  // Panel scripts are classic browser scripts in a chrome:// iframe. They
  // share one global scope across panel/*.js (state, setHTML, postToHost, …)
  // and use browser APIs ESLint cannot resolve as modules. Relax no-undef /
  // unused-vars false positives for this tree only.
  overrides: [
    {
      // Userscript build scripts are Node ESM run by `node` directly.
      // web/build.mjs + web/test/e2e.mjs are the same shape (Node ESM, no DOM).
      files: ["userscript/**/*.mjs", "web/**/*.mjs", "scripts/**/*.mjs"],
      languageOptions: {
        globals: {
          process: "readonly",
          console: "readonly",
          Buffer: "readonly",
          fetch: "readonly",
          setTimeout: "readonly",
          URL: "readonly",
        },
      },
    },
    {
      files: ["addon/content/panel/**/*.js"],
      rules: {
        // Cross-file globals (shared → render → host → translate → main).
        "no-undef": "off",
        "no-unused-vars": "off",
        "no-useless-assignment": "off",
        "no-empty": ["error", { allowEmptyCatch: true }],
        "no-cond-assign": "off",
      },
    },
  ],
});
