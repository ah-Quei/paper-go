declare const _globalThis: {
  [key: string]: any;
  Zotero: _ZoteroTypes.Zotero;
  ztoolkit: ZToolkit;
  addon: typeof addon;
};

declare type ZToolkit = ReturnType<
  typeof import("../src/utils/ztoolkit").createZToolkit
>;

declare const ztoolkit: ZToolkit;

declare const rootURI: string;

declare const addon: import("../src/addon").default;

declare const __env__: "production" | "development";

// Gecko platform globals (Firefox 140 ESR / Zotero 9)
declare const IOUtils: {
  read(path: string): Promise<Uint8Array>;
  readUTF8(path: string): Promise<string>;
  write(path: string, data: Uint8Array): Promise<number>;
  writeUTF8(path: string, data: string): Promise<number>;
  makeDirectory(
    path: string,
    opts?: {
      createAncestors?: boolean;
      ignoreExisting?: boolean;
      permissions?: number;
    },
  ): Promise<void>;
  stat(path: string): Promise<{
    creationTime?: number;
    lastAccessed?: number;
    lastModified?: number;
    path?: string;
    permissions?: number;
  }>;
  remove(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  hasChildren(path: string): Promise<boolean>;
  getChildren(path: string): Promise<string[]>;
};

declare const PathUtils: {
  join(...paths: string[]): string;
  filename(path: string): string;
  parent(path: string): string;
  joinRelative(path: string, relativePath: string): string;
};

declare const Components: any;
