/**
 * Minimal typings for the Tampermonkey / Violentmonkey GM_* APIs used by the
 * userscript build. The sandbox is a browser context, so DOM types come from
 * the standard lib.
 */

declare function GM_xmlhttpRequest(details: any): { abort(): void };
declare function GM_setValue(key: string, value: any): void;
declare function GM_getValue(key: string, defaultValue?: any): any;
declare function GM_deleteValue(key: string): void;
declare function GM_listValues(): string[];
declare function GM_getResourceURL(name: string): string;
declare function GM_registerMenuCommand(
  name: string,
  fn: () => void,
  accessKey?: string,
): number;

interface GMXHRResponse {
  status: number;
  statusText: string;
  responseHeaders: string;
  finalUrl: string;
  response: any;
  responseText: string;
}

declare const GM:
  | {
      xmlHttpRequest(details: any): Promise<GMXHRResponse> & {
        abort(): void;
      };
      setValue(key: string, value: any): Promise<void>;
      getValue(key: string, defaultValue?: any): Promise<any>;
      deleteValue(key: string): Promise<void>;
      listValues(): Promise<string[]>;
    }
  | undefined;

/** Demo hook: a page can inject pre-parsed data to render without MinerU. */
interface Window {
  __PAPERGO_DEMO__?: any;
}
