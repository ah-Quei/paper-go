import zotero from "@zotero-plugin/eslint-config";

export default zotero({
  // Panel scripts are classic browser scripts in a chrome:// iframe. They
  // share one global scope across panel/*.js (state, setHTML, postToHost, …)
  // and use browser APIs ESLint cannot resolve as modules. Relax no-undef /
  // unused-vars false positives for this tree only.
  overrides: [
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
