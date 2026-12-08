import { z } from 'zod';
import { Workflow } from './workflows.js';

// POST /workflows/compile (API_CONTRACT.md section 6, shape suggested there; REQ-101, REQ-106).

/** 4000 characters is a long paragraph; the eval descriptions are under 400. */
export const COMPILE_DESCRIPTION_MAX = 4_000;

/** Choices a description left open (REQ-328): only with NL_COMPILER_QUESTIONS on, and never empty. */
export const CompileQuestions = z.array(z.string().min(1).max(300)).min(1).max(3);

export const CompileRequest = z.strictObject({
  description: z.string().trim().min(1).max(COMPILE_DESCRIPTION_MAX),
});

/** 201: the draft, stored like any POST /workflows draft; it still has to be published. */
export const CompileDraftResponse = z.strictObject({
  draft: Workflow,
  explanation: z.string(),
  warnings: z.array(z.string()),
  questions: CompileQuestions.optional(),
  /** "Recorded on <slug>, <date>" when the demo replayed a recorded answer (REQ-551). */
  recorded: z.string().optional(),
});

/** 200: the catalog can't express it; nothing is created. */
export const CompileRefusalResponse = z.strictObject({
  refusal: z.strictObject({
    reason: z.string(),
    missing_capabilities: z.array(z.string()),
  }),
  recorded: z.string().optional(),
});

export type CompileRequest = z.infer<typeof CompileRequest>;
export type CompileDraftResponse = z.infer<typeof CompileDraftResponse>;
export type CompileRefusalResponse = z.infer<typeof CompileRefusalResponse>;
