export declare const README_PAGES: Record<string, readonly string[]>;
export declare const DOC_PAGES: Record<string, string>;
export declare const SAD_MAP: Record<number, string>;
export declare function slug(heading: string): string;
export declare function sections(text: string): Map<string, string>;
export declare function rewriteLinks(text: string, docPath: string, repo: string): string;
export declare function sadMap(sad: string, repo: string): string;
export declare function buildWiki(root: string, repo?: string): Map<string, string>;
export declare function diffWiki(
  pages: Map<string, string>,
  wikiDir: string,
): { changed: string[]; extra: string[] };
