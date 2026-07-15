import zotero from "@zotero-plugin/eslint-config";

export default zotero({
  // viewer.js is a hand-written browser script that runs in a chrome://
  // iframe. It uses browser globals (window, document, fetch, ...) and
  // Zotero chrome globals (IOUtils, pdfjsLib, ...) that ESLint can't see.
  // Relax the rules that produce false positives for this file only.
  overrides: [
    {
      files: ["addon/content/viewer.js"],
      rules: {
        "no-undef": "off",
        "no-empty": ["error", { allowEmptyCatch: true }],
        "no-unused-vars": [
          "error",
          { vars: "all", args: "none", caughtErrors: "none" },
        ],
      },
    },
  ],
});
