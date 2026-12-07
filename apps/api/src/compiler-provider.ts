import {
  loadRecordedProvider,
  OpenAiCompatibleProvider,
  openRecordingFile,
  RECORDED_META,
  recordingAiProvider,
  RecordingsError,
} from '@relay/clients';
import type { AiProvider, AiResponse } from '@relay/engine';
import { ConfigError, type ApiConfig } from './config.js';
import type { Logger } from './observability/logger.js';

// A model reply holds one workflow; 1 MiB is far above any real one and bounds a runaway.
const COMPILER_MAX_RESPONSE_BYTES = 1_048_576;

/**
 * The compiler's model: the live OpenAI-compatible one, recording to NL_COMPILER_RECORD_TO when set,
 * or recorded answers replayed from NL_COMPILER_RECORDINGS_FILE (REQ-551). A file that can't be read or
 * written stops the api at start, naming its variable.
 */
export function compilerProviderFor(
  ai: NonNullable<ApiConfig['compilerAi']>,
  logger: Logger,
): AiProvider {
  if (ai.mode === 'recorded') {
    try {
      return loadRecordedProvider(ai.recordingsFile);
    } catch (err) {
      const why = err instanceof RecordingsError ? err.message : 'cannot be read';
      throw new ConfigError(
        ['NL_COMPILER_RECORDINGS_FILE'],
        `NL_COMPILER_RECORDINGS_FILE: ${why}`,
        {
          cause: err,
        },
      );
    }
  }
  const live = new OpenAiCompatibleProvider({
    baseUrl: ai.baseUrl,
    apiKey: ai.apiKey,
    maxResponseBytes: COMPILER_MAX_RESPONSE_BYTES,
  });
  if (ai.recordTo === null) return live;
  let append: (line: string) => Promise<void>;
  try {
    append = openRecordingFile(ai.recordTo);
  } catch (err) {
    throw new ConfigError(['NL_COMPILER_RECORD_TO'], 'NL_COMPILER_RECORD_TO: cannot be written', {
      cause: err,
    });
  }
  return recordingAiProvider(live, append, (err, key) => {
    logger.error(
      { err, recording_key: key },
      'recording a compiler answer failed; the answer was still used, record this prompt again',
    );
  });
}

export function recordedLabelOf(response: AiResponse): string | undefined {
  return response.meta?.[RECORDED_META];
}
