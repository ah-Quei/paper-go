/**
 * Environment shims: the userscript runs in a Tampermonkey/VM sandbox, but the
 * same bundle is also loaded directly by the local demo harness (a plain page
 * with fetch). Every host capability therefore goes through this module.
 */

export interface XhrOptions {
  method: string;
  url: string;
  headers?: Record<string, string>;
  /** Request body as bytes/blob (upload) or a string. */
  body?: ArrayBuffer | Uint8Array | Blob | string;
  /** "json" (default) | "arraybuffer" | "text" */
  responseType?: "json" | "arraybuffer" | "text";
  timeoutMs?: number;
  onProgress?: (loaded: number, total: number) => void;
}

export interface XhrResult<T = any> {
  status: number;
  statusText: string;
  response: T;
  responseText: string;
}

function hasGM(): boolean {
  return (
    typeof GM_xmlhttpRequest !== "undefined" ||
    (typeof GM !== "undefined" &&
      !!GM &&
      typeof GM.xmlHttpRequest === "function")
  );
}

function gmRequest(opts: XhrOptions): Promise<XhrResult> {
  const details: any = {
    method: opts.method,
    url: opts.url,
    headers: opts.headers || {},
    timeout: opts.timeoutMs ?? 180_000,
    responseType: opts.responseType || "json",
    data: opts.body,
  };
  if (opts.onProgress) {
    details.onprogress = (e: any) => {
      opts.onProgress?.(e.loaded || 0, e.total || 0);
    };
  }

  const finish = (
    resolve: (v: XhrResult) => void,
    reject: (e: Error) => void,
  ) => {
    details.onload = (r: any) =>
      resolve({
        status: r.status,
        statusText: r.statusText || "",
        response: r.response,
        responseText: r.responseText || "",
      });
    details.onerror = () =>
      reject(new Error(`network error: ${opts.method} ${opts.url}`));
    details.ontimeout = () =>
      reject(new Error(`timeout: ${opts.method} ${opts.url}`));
  };

  // Prefer the promise API (GM.*) when present; fall back to the callback API.
  if (
    typeof GM !== "undefined" &&
    GM &&
    typeof GM.xmlHttpRequest === "function"
  ) {
    return GM.xmlHttpRequest(details).then((r: any) => ({
      status: r.status,
      statusText: r.statusText || "",
      response: r.response,
      responseText: r.responseText || "",
    }));
  }
  return new Promise<XhrResult>((resolve, reject) => {
    finish(resolve, reject);
    GM_xmlhttpRequest(details);
  });
}

async function fetchRequest(opts: XhrOptions): Promise<XhrResult> {
  // Fallback for the demo harness: browser fetch (subject to page CORS).
  const init: RequestInit = {
    method: opts.method,
    headers: opts.headers || {},
    body: opts.body as any,
  };
  const res = await fetch(opts.url, init);
  const type = opts.responseType || "json";
  if (type === "arraybuffer") {
    return {
      status: res.status,
      statusText: res.statusText,
      response: await res.arrayBuffer(),
      responseText: "",
    };
  }
  const text = await res.text();
  let response: any = text;
  if (type === "json") {
    try {
      response = JSON.parse(text);
    } catch {
      response = null;
    }
  }
  return {
    status: res.status,
    statusText: res.statusText,
    response,
    responseText: text,
  };
}

/** Cross-origin request that bypasses the page CORS policy when GM is present. */
export async function xhr<T = any>(opts: XhrOptions): Promise<XhrResult<T>> {
  if (hasGM()) return gmRequest(opts) as Promise<XhrResult<T>>;
  return fetchRequest(opts) as Promise<XhrResult<T>>;
}

/* ---------------- persistent storage ---------------- */

export function storeGet<T>(key: string, fallback: T): T {
  try {
    if (typeof GM_getValue === "function") {
      const v = GM_getValue(key);
      return v === undefined ? fallback : (v as T);
    }
    const raw = localStorage.getItem(`papergo:${key}`);
    return raw == null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}

export function storeSet(key: string, value: unknown): void {
  try {
    if (typeof GM_setValue === "function") {
      GM_setValue(key, value);
      return;
    }
    localStorage.setItem(`papergo:${key}`, JSON.stringify(value));
  } catch {
    /* storage unavailable — settings just won't persist */
  }
}

export function menuCommand(label: string, fn: () => void): void {
  try {
    if (typeof GM_registerMenuCommand === "function")
      GM_registerMenuCommand(label, fn);
  } catch {
    /* menu commands are optional */
  }
}
