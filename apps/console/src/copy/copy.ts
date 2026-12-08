import type { ApprovalStatus, RunStatus, StepStatus, WorkflowStatus } from '@relay/contract';

/*
 * The console's words in one place (REQ-307): status labels, button verbs and the glossary,
 * written to the voice rules in ADR-0003. Lead with the state, then the next action; name the
 * actor; numbers over adjectives; sentence case; no exclamation marks; the product never says
 * "I" or "we". `test/unit/copy.test.ts` checks every UI string against CLAIMS_CHECK.
 */

export const RUN_LABELS: Readonly<Record<RunStatus, string>> = {
  queued: 'Queued',
  running: 'Running',
  waiting_approval: 'Waiting for approval',
  succeeded: 'Succeeded',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

export const STEP_LABELS: Readonly<Record<StepStatus, string>> = {
  dispatching: 'Sending',
  retry_wait: 'Retrying',
  waiting: 'Waiting',
  succeeded: 'Succeeded',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

export const APPROVAL_LABELS: Readonly<Record<ApprovalStatus, string>> = {
  pending: 'Waiting for a decision',
  approved: 'Approved',
  rejected: 'Rejected',
  closed: 'Closed',
};

export const WORKFLOW_LABELS: Readonly<Record<WorkflowStatus, string>> = {
  draft: 'Draft',
  published: 'Published',
};

const LABELS: Readonly<Record<string, string>> = {
  ...APPROVAL_LABELS,
  ...WORKFLOW_LABELS,
  ...STEP_LABELS,
  ...RUN_LABELS,
};

/**
 * The label for any run, step, approval or workflow status. A step waiting to retry says when
 * ("Retrying in 30 s") once the wait is known. An unknown status shows as it came, so a new
 * api value is still readable.
 */
export function statusLabel(status: string, retryInSeconds?: number): string {
  if (status === 'retry_wait' && retryInSeconds !== undefined) {
    return `Retrying in ${String(Math.max(0, Math.ceil(retryInSeconds)))} s`;
  }
  return LABELS[status] ?? status;
}

/** Button verbs: each names its outcome, never "OK", "Submit" or "Yes". */
export const VERBS = {
  approve: 'Approve and continue',
  reject: 'Reject and stop run',
  cancelRun: 'Cancel run',
  rerun: 'Re-run',
  runNow: 'Run now',
  publish: 'Publish',
  rollBack: 'Roll back',
  copy: 'Copy',
  retryLoad: 'Try again',
  keepEditing: 'Keep editing',
  undo: 'Undo',
  viewRun: 'View run',
  dismiss: 'Dismiss',
} as const;

export interface GlossaryEntry {
  /** The plain word the Simple view uses. */
  readonly term: string;
  /** One sentence, for the "?" popover (REQ-364). */
  readonly plain: string;
  /** The developer term, shown in mono in the Developer view. */
  readonly developer?: string;
  /** One worked example under the sentence, from the demo workflows (REQ-364). */
  readonly example: string;
}

export const GLOSSARY: readonly GlossaryEntry[] = [
  {
    term: 'Workflow',
    plain: 'A set of steps that run in order each time something starts it.',
    developer: 'definition',
    example: 'Support triage reads a new ticket, sorts it and routes it to the right team.',
  },
  {
    term: 'Run',
    plain: 'One go through a workflow, from the trigger to the last step.',
    developer: 'run_id',
    example:
      'One support ticket going through support triage, from the webhook call to the last step.',
  },
  {
    term: 'Step',
    plain: 'One action in a run, such as calling a service or asking for approval.',
    developer: 'step_seq',
    example: 'In support triage, classify is one step and notify_support is another.',
  },
  {
    term: 'Trigger',
    plain: 'What starts a run: a webhook call, a schedule or someone pressing Run now.',
    example: 'A helpdesk calls the workflow’s webhook when a ticket arrives.',
  },
  {
    term: 'Approval',
    plain: 'A step that waits for a person to approve or reject before the run goes on.',
    example: 'An expense over $100 waits until someone in finance approves it.',
  },
  {
    term: 'Retry',
    plain: 'Relay tries a failed call again after a wait, up to the limit the step sets.',
    example: 'A service answers 503, so Relay waits and calls it again.',
  },
  {
    term: 'Step key',
    plain:
      'A key sent with each outside call, so a service that honours it acts on the call once, even after a crash.',
    developer: 'idempotency key {run_id}:{step_seq}',
    example:
      'Run 41, step 4 sends key 41:4 every time, so a shop that honours the key refunds the order once.',
  },
  {
    term: 'Effectively once',
    plain:
      'A step whose service honours its key takes effect once, even if Relay has to send it again after a restart.',
    example: 'The worker restarts mid-send; an email service that honours the key sends one email.',
  },
  {
    term: 'Checkpoint',
    plain: 'Relay saves each step as it finishes, so a run picks up where it stopped.',
    example: 'After a crash at step 4, the run starts again at step 4, not step 1.',
  },
  {
    term: 'Step cap',
    plain: 'The most steps one run may take. A run that reaches it stops and fails.',
    example: 'A loop that never ends stops at the cap and the run fails with a reason naming it.',
  },
  {
    term: 'AI step',
    plain: 'A step where the AI picks one of the options you defined, checked before it is used.',
    developer: 'output_schema',
    example:
      'Support triage’s AI sorts a ticket as a refund request, a complaint or a question, and nothing else gets through.',
  },
];

/** Where the empty states' "learn more" links point: the README sections on the repo. */
const README = 'https://github.com/geopjinfo/relay-capstone/blob/main/README.md';

/** The glossary entry for a term; a missing one is a copy bug, so it throws. */
export function glossaryEntry(term: string): GlossaryEntry {
  const entry = GLOSSARY.find((g) => g.term === term);
  if (entry === undefined) throw new Error(`No glossary entry for ${term}`);
  return entry;
}

function plainFor(term: string): string {
  return glossaryEntry(term).plain;
}

export interface EmptyStateCopy {
  readonly title: string;
  /** One sentence, taken from the glossary so the two never disagree. */
  readonly concept: string;
  /** The next step from this screen: an in-console route or the API reference. */
  readonly action: { readonly label: string; readonly href: string };
  /** The README section that explains the concept, opened in a new tab. */
  readonly link: { readonly label: string; readonly href: string };
  /** The drawing above it (REQ-306): schematic in Developer, friendlier in Simple. */
  readonly illustration: IllustrationSubject;
}

export type IllustrationSubject = 'workflows' | 'runs' | 'approvals';

/** The Simple view's caption under each drawing (REQ-306): sentence case, plain words. */
export const ILLUSTRATION_CAPTIONS: Readonly<Record<IllustrationSubject, string>> = {
  workflows: 'Your steps, set up once and reused',
  runs: 'Each run, from start to finish',
  approvals: 'Decisions that wait for a person',
};

/**
 * Teaching empty states (REQ-366): a list with nothing in it yet names the concept, gives the
 * one next step and one place to read more. Workflows are created through the api for now, so
 * that action is the API reference.
 */
export const EMPTY_STATES = {
  workflows: {
    title: 'No workflows yet',
    concept: plainFor('Workflow'),
    action: { label: 'Open the API reference', href: '/docs' },
    link: { label: 'See the demo workflows', href: `${README}#demo-workflows` },
    illustration: 'workflows',
  },
  runs: {
    title: 'No runs yet',
    concept: plainFor('Run'),
    action: { label: 'Go to workflows', href: '#/workflows' },
    link: { label: 'How a run moves', href: `${README}#how-a-run-moves` },
    illustration: 'runs',
  },
  pendingApprovals: {
    title: 'No pending approvals',
    concept: plainFor('Approval'),
    action: { label: 'Go to runs', href: '#/runs' },
    link: { label: 'How approvals work', href: `${README}#run-state-machine` },
    illustration: 'approvals',
  },
  decidedApprovals: {
    title: 'No decided approvals',
    concept: plainFor('Approval'),
    action: { label: 'See pending approvals', href: '#/approvals' },
    link: { label: 'How approvals work', href: `${README}#run-state-machine` },
    illustration: 'approvals',
  },
} as const satisfies Readonly<Record<string, EmptyStateCopy>>;

/**
 * One tip per screen (REQ-367), each saying only what that screen does. Shown under the heading
 * until dismissed; Help brings them back.
 */
export const HINTS = {
  workflows:
    'Open a workflow in the builder to see its steps as a graph and try it on sample data.',
  runs: 'Filter the list, then save the filters as a view to come back to them in one click.',
  approvals: 'A run waits here until someone decides: Approve lets it go on, Reject stops it.',
  builder: 'Select a step and press an arrow key to move it; Tidy puts every step back in place.',
} as const satisfies Readonly<Record<string, string>>;

/*
 * Words the product never shows (ADR-0003): overclaims, alarm words and the product speaking
 * as "we". Each pattern is matched against every user-facing string, case-insensitively.
 */
export const CLAIMS_CHECK: readonly { pattern: RegExp; why: string }[] = [
  { pattern: /exactly[- ]once/i, why: 'Relay is effectively once, not exactly once' },
  { pattern: /never fails?/i, why: 'overclaim' },
  { pattern: /100\s?% reliable/i, why: 'overclaim' },
  { pattern: /zero downtime/i, why: 'overclaim' },
  { pattern: /always right/i, why: 'overclaim about the AI' },
  { pattern: /\b(invincible|magic(al)?|seamless(ly)?)\b/i, why: 'hype' },
  { pattern: /\b(oops|uh-oh|whoops)\b/i, why: 'tone: say what happened instead' },
  { pattern: /!/, why: 'no exclamation marks' },
  // "us" only as a word on its own, so "us-east-1" passes.
  {
    pattern: /\b(we|we're|we've|our)\b|(?<![\w-])us(?![\w-])/i,
    why: 'the product talks to "you", never as "we"',
  },
  { pattern: /\b(I|I'm|I've)\b/, why: 'the product never says "I"' },
  // Yes and No stay legal as table values; a button is checked by its verb shape (VERBS).
  { pattern: /^(ok|submit)$/i, why: 'buttons are verbs that name the outcome' },
  { pattern: /something went wrong/i, why: 'say what happened' },
];

/** The rules a string breaks; empty when it passes. */
export function claimProblems(text: string): string[] {
  return CLAIMS_CHECK.filter((c) => c.pattern.test(text.trim())).map((c) => c.why);
}
