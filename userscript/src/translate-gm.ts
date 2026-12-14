/**
 * GM_xmlhttpRequest transport for translateStreaming — userscript only.
 *
 * The block protocol lives in translate.ts (shared with the web service); this
 * file only knows how to move bytes through Tampermonkey's sandbox. GM
 * responses are not exposed as ReadableStream, so progress arrives as
 * incremental onprogress text and is fed to the shared accumulator.
 */

import type { Settings } from "./settings";
import { createBlockAccumulator } from "./translate";

export interface StreamOptions {
  settings: Settings;
  system: string;
  user: string;
  totalBlocks: number;
  onBlock?: (id: number, text: string, pct: number) => void;
}

export async function translateStreaming(
  opts: StreamOptions,
): Promise<Map<number, string>> {
  const { settings } = opts;
  const body = {
    model: settings.aiModelId,
    messages: [
      { role: "system", content: opts.system },
      { role: "user", content: opts.user },
    ],
    max_tokens: settings.aiMaxTokens || 16384,
    temperature: settings.aiTemperature ?? 0.3,
    stream: true,
  };

  const acc = createBlockAccumulator({
    totalBlocks: opts.totalBlocks,
    onBlock: opts.onBlock,
  });
  const base = String(settings.aiBaseUrl || "").replace(/\/$/, "");
  if (!base) throw new Error("AI Base URL 为空");
  if (!settings.aiApiKey) throw new Error("AI API Key 为空");

  await new Promise<void>((resolve, reject) => {
    let seen = 0;
    const handle = (r: { responseText: string }) => {
      const text = typeof r.responseText === "string" ? r.responseText : "";
      const chunk = text.slice(seen);
      seen = text.length;
      if (chunk) acc.consume(chunk);
    };

    const details: any = {
      method: "POST",
      url: `${base}/chat/completions`,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${settings.aiApiKey}`,
        Accept: "text/event-stream",
      },
      data: JSON.stringify(body),
      responseType: "text",
      timeout: 600_000,
      onprogress: (e: any) => {
        if (e?.responseText) handle({ responseText: e.responseText });
      },
      onload: (r: any) => {
        if (r.status < 200 || r.status >= 300) {
          reject(
            new Error(
              `AI 调用失败 HTTP ${r.status}: ${(r.responseText || "").slice(0, 200)}`,
            ),
          );
          return;
        }
        handle({ responseText: r.responseText || "" });
        acc.consume("", true);
        resolve();
      },
      onerror: () => reject(new Error("AI 请求网络错误")),
      ontimeout: () => reject(new Error("AI 请求超时")),
    };

    if (typeof GM_xmlhttpRequest === "function") {
      GM_xmlhttpRequest(details);
      return;
    }
    // Demo fallback: browser fetch with a real ReadableStream.
    void (async () => {
      try {
        const res = await fetch(`${base}/chat/completions`, {
          method: "POST",
          headers: details.headers,
          body: details.data,
        });
        if (!res.ok) throw new Error(`AI 调用失败 HTTP ${res.status}`);
        const reader = res.body?.getReader();
        if (!reader) throw new Error("响应不支持流式读取");
        const decoder = new TextDecoder();
        for (;;) {
          const { done: finished, value } = await reader.read();
          if (finished) break;
          acc.consume(decoder.decode(value, { stream: true }));
        }
        acc.consume("", true);
        resolve();
      } catch (e) {
        reject(e as Error);
      }
    })();
  });

  // Guard against a truncated response: every block must come back.
  if (acc.results.size < opts.totalBlocks) {
    const missing = opts.totalBlocks - acc.results.size;
    throw new Error(
      `翻译不完整：还有 ${missing} 个块未返回（可能达到 max_tokens 上限）`,
    );
  }
  return acc.results;
}
