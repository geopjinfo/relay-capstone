import { z } from 'zod';
import { Timestamp } from './common.js';

/** A prompt name, the same pattern as migration 0110's check (REQ-282). */
export const PROMPT_NAME_PATTERN = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
/** The most UTF-8 bytes one prompt version holds; the table's check has the same number. */
export const PROMPT_MAX_BYTES = 32_768;

const PromptName = z
  .string()
  .regex(PROMPT_NAME_PATTERN)
  .describe(
    'Lowercase letters, digits, `_`, `.` and `-`, starting with a letter or digit; at most 64',
  );

export const PromptParams = z.strictObject({ name: PromptName });
export type PromptParams = z.infer<typeof PromptParams>;

export const SavePromptRequest = z.strictObject({
  body: z
    .string()
    .min(1)
    .max(PROMPT_MAX_BYTES)
    .describe(
      'The prompt text, at most 32 KiB in UTF-8. It may hold templates such as {{trigger.body.text}}, resolved when a step runs.',
    ),
});
export type SavePromptRequest = z.infer<typeof SavePromptRequest>;

export const Prompt = z.strictObject({
  name: z.string(),
  version: z.int().positive(),
  hash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .describe('The sha256 of the text, in lowercase hex: what a node writes as {"$prompt": hash}'),
  body: z.string(),
  created_by: z.string(),
  created_at: Timestamp,
});
export type Prompt = z.infer<typeof Prompt>;

export const PromptList = z.strictObject({
  prompts: z.array(Prompt).describe("Each prompt's newest version, by name; at most 200"),
});
export type PromptList = z.infer<typeof PromptList>;

export const PromptHistory = z.strictObject({
  name: z.string(),
  versions: z.array(Prompt).describe('Every version, newest first; at most 200'),
});
export type PromptHistory = z.infer<typeof PromptHistory>;
