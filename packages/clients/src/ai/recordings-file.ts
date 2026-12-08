import { chmodSync, closeSync, openSync, readFileSync, truncateSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { parseRecordings, RecordedAiProvider } from './recorded-provider.js';

// The file side of recorded answers (REQ-551), shared by the worker and the api's compiler so
// both load and append the same way. Errors are thrown as they are; each caller names its variable.

/** Reads a recordings file once and replays it. Throws RecordingsError or the read error. */
export function loadRecordedProvider(file: string): RecordedAiProvider {
  return new RecordedAiProvider(parseRecordings(readFileSync(file, 'utf8')));
}

/**
 * Opens a recordings file for append and returns the appender. Done at start, so a path that
 * can't be written fails there and not after a paid call.
 */
export function openRecordingFile(file: string): (line: string) => Promise<void> {
  // Model output lands here, so only this process's user may read it, also in a file made earlier.
  closeSync(openSync(file, 'a', 0o600));
  chmodSync(file, 0o600);
  // A line cut short by a crash would join the next answer into one bad line: drop it, as the
  // loader would.
  const text = readFileSync(file, 'utf8');
  if (text !== '' && !text.endsWith('\n'))
    truncateSync(file, Buffer.byteLength(text.slice(0, text.lastIndexOf('\n') + 1)));
  return (line) => appendFile(file, line);
}
