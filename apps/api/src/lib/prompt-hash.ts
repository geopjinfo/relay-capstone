import { createHash } from 'node:crypto';

/** A prompt version's address: the sha256 of its UTF-8 text, as the engine's pattern expects. */
export const promptHash = (body: string): string =>
  createHash('sha256').update(body, 'utf8').digest('hex');

/** A lone UTF-16 surrogate would be stored as U+FFFD, so the text kept would differ from the text sent. */
export const hasLoneSurrogate = (text: string): boolean => /\p{Cs}/u.test(text);
