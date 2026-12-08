export declare const MARK: {
  readonly frame: {
    readonly x: number;
    readonly y: number;
    readonly size: number;
    readonly radius: number;
  };
  readonly line: string;
  readonly steps: readonly { readonly x: number; readonly y: number }[];
  readonly current: { readonly x: number; readonly y: number };
  readonly node: number;
  readonly stroke: number;
};
export declare const FAVICON_COLOURS: {
  readonly tile: string;
  readonly line: string;
  readonly current: string;
};
export declare const ICO_SIZES: readonly number[];
export declare function markSvg(): string;
export declare function logoSvg(): string;
export declare function faviconSvg(): string;
export declare function rasterise(size: number): Uint8Array;
export declare function png(size: number): Buffer;
export declare function faviconIco(): Buffer;
export declare function brandFiles(): Map<string, Buffer>;
export declare function readCurrent(file: string): Buffer;
