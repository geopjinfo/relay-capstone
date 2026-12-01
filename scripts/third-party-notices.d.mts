export interface LicenceEntry {
  name: string;
  versions: string[];
  paths: string[];
  homepage?: string;
}
/** One installed version's files, or several versions that ship the same ones. */
export interface NoticeBlock {
  versions: string[];
  text: string | null;
  notice: string | null;
}
export interface NoticePackage {
  name: string;
  versions: string[];
  licence: string;
  homepage: string | null;
  platform: boolean;
  blocks: NoticeBlock[];
}
export declare const ALLOWED_LICENCES: readonly string[];
export declare const PLATFORM_BINARY: RegExp;
export declare function collect(
  listing: Record<string, LicenceEntry[]>,
  canonicalApache?: string | null,
): NoticePackage[];
export declare function allowed(expression: string): boolean;
export declare function refused(packages: readonly NoticePackage[]): string[];
export declare function render(packages: readonly NoticePackage[], date: string): string;
export declare function stale(current: string, packages: readonly NoticePackage[]): boolean;
