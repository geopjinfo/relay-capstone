export interface LicenceEntry {
  name: string;
  versions: string[];
  paths: string[];
  homepage?: string;
}
export interface NoticePackage {
  name: string;
  versions: string[];
  licence: string;
  homepage: string | null;
  text: string | null;
  notice: string | null;
}
export declare const ALLOWED_LICENCES: readonly string[];
export declare const PLATFORM_BINARY: RegExp;
export declare function collect(listing: Record<string, LicenceEntry[]>): NoticePackage[];
export declare function refused(packages: readonly NoticePackage[]): string[];
export declare function render(packages: readonly NoticePackage[], date: string): string;
