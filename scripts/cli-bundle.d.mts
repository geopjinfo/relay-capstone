export declare function bundleCli(outDir?: string): Promise<string>;
export declare function bundledPackages(metafile: {
  readonly inputs: Readonly<Record<string, unknown>>;
}): string[];
export declare function missingNotices(names: readonly string[], notices: string): string[];
