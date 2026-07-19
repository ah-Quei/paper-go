/**
 * Lightweight programming-language detection for MinerU / LLM code bodies.
 * Used so markdown fences and <code class="language-xxx"> enable highlight.js.
 */

const KNOWN = new Set([
  "java",
  "python",
  "py",
  "javascript",
  "js",
  "typescript",
  "ts",
  "c",
  "cpp",
  "csharp",
  "cs",
  "go",
  "rust",
  "ruby",
  "php",
  "swift",
  "kotlin",
  "scala",
  "r",
  "matlab",
  "bash",
  "shell",
  "sh",
  "sql",
  "html",
  "xml",
  "css",
  "json",
  "yaml",
  "yml",
  "toml",
  "dockerfile",
  "makefile",
  "algorithm",
  "pseudo",
  "plaintext",
  "txt",
  "text",
]);

/** Normalize aliases to highlight.js language ids. */
export function normalizeLangId(lang: string | undefined | null): string {
  if (!lang) return "";
  const l = String(lang).trim().toLowerCase();
  if (!l || l === "txt" || l === "text" || l === "plaintext" || l === "plain")
    return "";
  if (l === "py") return "python";
  if (l === "js") return "javascript";
  if (l === "ts") return "typescript";
  if (l === "c++" || l === "cplusplus") return "cpp";
  if (l === "c#" || l === "cs") return "csharp";
  if (l === "sh" || l === "shell" || l === "zsh") return "bash";
  if (l === "pseudo" || l === "pseudocode") return "plaintext";
  if (l === "algorithm") return "plaintext";
  if (KNOWN.has(l)) return l;
  // Unknown token — still pass through if alphanumeric (hljs may support it)
  if (/^[a-z][a-z0-9+#_-]*$/i.test(l)) return l;
  return "";
}

/**
 * Guess language from source text when fence/lang is missing or generic.
 */
export function detectCodeLanguage(code: string): string {
  const s = String(code || "");
  if (!s.trim()) return "";

  // Strong signals first
  if (
    /\bpackage\s+[\w.]+;/.test(s) ||
    /\bimport\s+java\./.test(s) ||
    /\bpublic\s+class\b/.test(s) ||
    /\bSystem\.out\.println\b/.test(s) ||
    /\bthrows\s+\w+Exception\b/.test(s)
  ) {
    return "java";
  }
  if (
    /^\s*def\s+\w+\s*\(/m.test(s) ||
    /^\s*from\s+\w+(\.\w+)*\s+import\b/m.test(s) ||
    /^\s*import\s+\w+(\.\w+)*\s*$/m.test(s) ||
    /\bprint\s*\(/.test(s) ||
    /\bself\./.test(s) ||
    /:\s*(#.*)?$/m.test(s) && /\bdef\b|\bclass\b/.test(s)
  ) {
    return "python";
  }
  if (
    /#include\s*[<"]/.test(s) ||
    /\bint\s+main\s*\(/.test(s) ||
    /\bstd::/.test(s) ||
    /\bcout\s*<</.test(s)
  ) {
    return /\bclass\s+\w+\s*\{/.test(s) || /\bstd::/.test(s) || /\btemplate\s*</.test(s)
      ? "cpp"
      : "c";
  }
  if (
    /\bfunction\b/.test(s) ||
    /\bconst\s+\w+\s*=/.test(s) ||
    /=>\s*\{/.test(s) ||
    /\bconsole\.log\b/.test(s) ||
    /\brequire\s*\(/.test(s) ||
    /\bexport\s+(default|const|function)\b/.test(s)
  ) {
    if (/\binterface\s+\w+/.test(s) || /:\s*(string|number|boolean)\b/.test(s))
      return "typescript";
    return "javascript";
  }
  if (/\bfn\s+\w+/.test(s) || /\blet\s+mut\b/.test(s) || /\bprintln!\s*!/.test(s))
    return "rust";
  if (/\bfunc\s+\w+\(/.test(s) && /\bpackage\s+\w+/.test(s)) return "go";
  if (/^\s*SELECT\b/im.test(s) || /\bFROM\s+\w+/i.test(s) && /\bWHERE\b/i.test(s))
    return "sql";
  if (/^\s*<\?xml/i.test(s) || /^\s*<html/i.test(s) || /<\/\w+>/.test(s))
    return /^\s*<html/i.test(s) ? "html" : "xml";
  if (/^\s*\{[\s\S]*"[^"]+"\s*:/.test(s.trim())) return "json";
  if (/^\s*#!/.test(s) || /\becho\s+/.test(s) || /\bif\s+\[\s+/.test(s))
    return "bash";
  // Pseudocode / algorithms
  if (
    /\bAlgorithm\b/i.test(s) ||
    /←|:=/.test(s) ||
    /\bfor\s+each\b/i.test(s) ||
    /\bend\s+(if|for|while|function)\b/i.test(s)
  ) {
    return "plaintext";
  }
  return "";
}

/** Parse optional ```lang fence; return { lang, code }. */
export function stripCodeFence(body: string): { lang: string; code: string } {
  let code = String(body || "").trim();
  let lang = "";
  const m = code.match(/^```([\w+-]*)\s*\n?/);
  if (m) {
    lang = m[1] || "";
    code = code.slice(m[0].length);
  }
  if (code.endsWith("```")) code = code.slice(0, -3);
  code = code.replace(/\s+$/, "");
  return { lang: normalizeLangId(lang), code };
}

/**
 * Ensure code_body has a useful ```lang fence for highlight.js / markdown.
 * Prefers existing non-generic fence lang, else detects from content.
 */
export function ensureFencedCodeBody(
  body: string,
  preferredLang?: string,
): string {
  const { lang: fenceLang, code } = stripCodeFence(body);
  let lang =
    normalizeLangId(preferredLang) ||
    fenceLang ||
    detectCodeLanguage(code);
  // Don't force ```plaintext fence — empty lang is fine for plain code.
  if (lang === "plaintext") lang = "";
  if (lang) return "```" + lang + "\n" + code + "\n```";
  return "```\n" + code + "\n```";
}
