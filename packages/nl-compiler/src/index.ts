export {
  compile,
  MAX_REPAIRS,
  PROMPT_VERSION,
  PROMPT_VERSION_QUESTIONS,
  promptTemplate,
  promptVersion,
  type CompileDeps,
  type PromptOptions,
  type CompileResult,
} from './compile.js';
export { activeCatalog, type ActiveCatalog, type CatalogInput } from './active-catalog.js';
export { catalogDigest } from './digest.js';
export {
  judge,
  parseAnswer,
  readAnswer,
  secretsIn,
  type Candidate,
  type CompileIssue,
  type CompileIssueCode,
  type DraftIdentity,
} from './referee.js';
export { approvalDominates, approvalGaps, hasLiveBranching, type ApprovalGap } from './graph.js';
export {
  NL_HELD_OUT_SHA256,
  parseEvalCase,
  ratesOf,
  runEval,
  scoreCase,
  summarize,
  type CaseScore,
  type EvalCase,
  type EvalRates,
  type EvalReport,
  type Rate,
} from './eval/score.js';
export {
  ADVERSARIAL_ATTACKS,
  parseAdversarialCase,
  runAdversarial,
  scoreAdversarial,
  summarizeAdversarial,
  type AdversarialAttack,
  type AdversarialCase,
  type AdversarialReport,
  type AdversarialScore,
} from './eval/adversarial.js';
