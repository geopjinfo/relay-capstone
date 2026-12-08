/** The console screens the proof points show (REQ-398), in page order. */
export const SHOTS = [
  { id: 'timeline', proof: 'proof-finishes' },
  { id: 'inspector', proof: 'proof-once' },
  { id: 'approval', proof: 'proof-decide' },
  { id: 'ai', proof: 'proof-ai' },
  { id: 'run', proof: 'proof-show' },
] as const;

export type ShotId = (typeof SHOTS)[number]['id'];

export const THEMES = ['light', 'dark'] as const;
export type Theme = (typeof THEMES)[number];

export type ShotFormat = 'avif' | 'webp';

/** The file under public/shots/, served at /shots/. */
export function shotFile(id: ShotId, theme: Theme, format: ShotFormat): string {
  return `${id}-${theme}.${format}`;
}

/** Each image file's ceiling: lazy and below the fold, but still kept small (REQ-398). */
export const SHOT_MAX_BYTES = 120 * 1024;
