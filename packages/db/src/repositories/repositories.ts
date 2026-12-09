import type { Kysely } from 'kysely';
import type { Database } from '../schema/tables.js';
import { createApprovalRepository, type ApprovalRepository } from './approval-repository.js';
import {
  createApprovalReceiptRepository,
  type ApprovalReceiptRepository,
} from './approval-receipt-repository.js';
import { createAuditRepository, type AuditRepository } from './audit-repository.js';
import { createBulkActionRepository, type BulkActionRepository } from './bulk-action-repository.js';
import { createAiBudgetRepository, type AiBudgetRepository } from './ai-budget-repository.js';
import { createExampleRepository, type ExampleRepository } from './example-repository.js';
import {
  createWorkspaceTemplateRepository,
  type WorkspaceTemplateRepository,
} from './workspace-template-repository.js';
import { createEvalRunRepository, type EvalRunRepository } from './eval-run-repository.js';
import {
  createEvalScheduleRepository,
  type EvalScheduleRepository,
} from './eval-schedule-repository.js';
import { createEvalSuiteRepository, type EvalSuiteRepository } from './eval-suite-repository.js';
import { createAiRunKeyRepository, type AiRunKeyRepository } from './ai-run-key-repository.js';
import { createCostLedgerRepository, type CostLedgerRepository } from './cost-ledger-repository.js';
import {
  createSpendAnomalyRepository,
  type SpendAnomalyRepository,
} from './spend-anomaly-repository.js';
import {
  createAiBudgetHoldRepository,
  type AiBudgetHoldRepository,
} from './ai-budget-hold-repository.js';
import { createJobRepository, type JobRepository } from './job-repository.js';
import { createIntakeHoldRepository, type IntakeHoldRepository } from './intake-hold-repository.js';
import { createRetentionRepository, type RetentionRepository } from './retention-repository.js';
import { createOrgPlanRepository, type OrgPlanRepository } from './org-plan-repository.js';
import { createRunEventRepository, type RunEventRepository } from './run-event-repository.js';
import { createRunRepository, type RunRepository } from './run-repository.js';
import { createPromptRepository, type PromptRepository } from './prompt-repository.js';
import {
  createRetryPolicyRepository,
  type RetryPolicyRepository,
} from './retry-policy-repository.js';
import { createScheduleRepository, type ScheduleRepository } from './schedule-repository.js';
import { createStatsRepository, type StatsRepository } from './stats-repository.js';
import { createStepRepository, type StepRepository } from './step-repository.js';
import { createTriggerKeyRepository, type TriggerKeyRepository } from './trigger-key-repository.js';
import { DEFAULT_SCOPE, type WorkspaceScope } from './tenancy.js';
import { createWorkflowRepository, type WorkflowRepository } from './workflow-repository.js';
import { createWorkflowUiRepository, type WorkflowUiRepository } from './workflow-ui-repository.js';
import {
  createWorkflowGitSourceRepository,
  type WorkflowGitSourceRepository,
} from './workflow-git-source-repository.js';
import {
  createWorkflowCommentRepository,
  type WorkflowCommentRepository,
} from './workflow-comment-repository.js';
import {
  createWorkflowReviewRepository,
  type WorkflowReviewRepository,
} from './workflow-review-repository.js';
import {
  createBuilderDraftRepository,
  type BuilderDraftRepository,
} from './builder-draft-repository.js';
import {
  createBuilderPresenceRepository,
  type BuilderPresenceRepository,
} from './builder-presence-repository.js';
import { createSampleRepository, type SampleRepository } from './sample-repository.js';
import {
  createSampleCaptureRepository,
  type SampleCaptureRepository,
} from './sample-capture-repository.js';
import { createTestCaseRepository, type TestCaseRepository } from './test-case-repository.js';
import { createWaitpointRepository, type WaitpointRepository } from './waitpoint-repository.js';
import { createChildRunRepository, type ChildRunRepository } from './child-run-repository.js';

/** The repositories one transaction can use; each is built on that transaction. */
export interface Repositories {
  /** AI budgets (REQ-417): the api sets them, workers hold spend against them. */
  readonly aiBudgets: AiBudgetRepository;
  readonly evalSuites: EvalSuiteRepository;
  readonly evalRuns: EvalRunRepository;
  readonly evalSchedules: EvalScheduleRepository;
  readonly spendAnomalies: SpendAnomalyRepository;
  readonly aiRunKeys: AiRunKeyRepository;
  readonly approvals: ApprovalRepository;
  /** Approval receipts (REQ-383): the api's decision appends; the worker never calls it. */
  readonly approvalReceipts: ApprovalReceiptRepository;
  /** The api's audit writer (REQ-215); the worker never appends. */
  readonly audit: AuditRepository;
  /** The api's bulk cancel and re-run (REQ-232); the worker never calls it. */
  readonly bulkActions: BulkActionRepository;
  /** The AI cost ledger (REQ-281): the worker appends in the result checkpoint. */
  readonly costLedger: CostLedgerRepository;
  readonly aiBudgetHolds: AiBudgetHoldRepository;
  readonly jobs: JobRepository;
  /** The api's intake holds (REQ-385); the worker never calls it. */
  readonly intakeHolds: IntakeHoldRepository;
  /** The api's run retention setting (REQ-267); the worker never calls it. */
  readonly retention: RetentionRepository;
  /** The org plan of the api's workspace (REQ-750); the worker has no grant to read it. */
  readonly plans: OrgPlanRepository;
  readonly runs: RunRepository;
  /** Node retry policies (REQ-584): the api appends versions, the worker reads a run's pin. */
  readonly retryPolicies: RetryPolicyRepository;
  /** The api's prompt registry (REQ-282): publish reads it; the worker never does. */
  readonly prompts: PromptRepository;
  /** The api's schedules (REQ-233); the worker never calls it. */
  readonly schedules: ScheduleRepository;
  /** The change feed outbox (REQ-235): the api's relay reads it; nothing writes it directly. */
  readonly runEvents: RunEventRepository;
  readonly stats: StatsRepository;
  readonly steps: StepRepository;
  /** The api's trigger Idempotency-Keys (REQ-229); the worker never calls it. */
  readonly triggerKeys: TriggerKeyRepository;
  readonly workflows: WorkflowRepository;
  /** The api's builder metadata (REQ-313); the worker never calls it. */
  readonly workflowUi: WorkflowUiRepository;
  /** The api's Git links (REQ-504); the worker never calls it. */
  readonly workflowGitSources: WorkflowGitSourceRepository;
  /** Review comments on steps (REQ-331); the worker never calls it. */
  readonly workflowComments: WorkflowCommentRepository;
  readonly workflowReviews: WorkflowReviewRepository;
  /** Example workflows (REQ-346); the worker never calls it. */
  readonly examples: ExampleRepository;
  /** Workspace templates (REQ-345); the worker never calls it. */
  readonly workspaceTemplates: WorkspaceTemplateRepository;
  readonly builderDrafts: BuilderDraftRepository;
  /** Who has the builder open and the soft edit lock (REQ-330); the worker never calls it. */
  readonly builderPresence: BuilderPresenceRepository;
  readonly samples: SampleRepository;
  /** Sample capture sessions (REQ-336); the worker never calls it. */
  readonly sampleCaptures: SampleCaptureRepository;
  readonly testCases: TestCaseRepository;
  /** wait_event waitpoints (REQ-284): the worker opens and settles them, delivery receives them. */
  readonly waitpoints: WaitpointRepository;
  readonly childRuns: ChildRunRepository;
}

/**
 * The api passes its workspace scope (REQ-210); the worker and the seeder pass none, since the
 * worker drains every workspace's queue and seeds belong to the default workspace.
 */
export function createRepositories(
  executor: Kysely<Database>,
  scope?: WorkspaceScope,
): Repositories {
  return {
    aiBudgets: createAiBudgetRepository(executor, scope),
    evalSuites: createEvalSuiteRepository(executor, scope),
    evalRuns: createEvalRunRepository(executor, scope),
    evalSchedules: createEvalScheduleRepository(executor, scope),
    spendAnomalies: createSpendAnomalyRepository(executor, scope),
    aiRunKeys: createAiRunKeyRepository(executor, scope),
    approvals: createApprovalRepository(executor, scope),
    approvalReceipts: createApprovalReceiptRepository(executor, scope ?? DEFAULT_SCOPE),
    audit: createAuditRepository(executor, scope),
    bulkActions: createBulkActionRepository(executor, scope),
    costLedger: createCostLedgerRepository(executor),
    aiBudgetHolds: createAiBudgetHoldRepository(executor),
    jobs: createJobRepository(executor, scope),
    intakeHolds: createIntakeHoldRepository(executor, scope),
    retention: createRetentionRepository(executor, scope),
    plans: createOrgPlanRepository(executor, scope ?? DEFAULT_SCOPE),
    runs: createRunRepository(executor, scope),
    retryPolicies: createRetryPolicyRepository(executor, scope),
    prompts: createPromptRepository(executor, scope),
    schedules: createScheduleRepository(executor, scope),
    runEvents: createRunEventRepository(executor),
    stats: createStatsRepository(executor, scope),
    steps: createStepRepository(executor),
    triggerKeys: createTriggerKeyRepository(executor, scope),
    workflows: createWorkflowRepository(executor, scope),
    workflowUi: createWorkflowUiRepository(executor, scope),
    workflowGitSources: createWorkflowGitSourceRepository(executor, scope),
    workflowComments: createWorkflowCommentRepository(executor, scope),
    workflowReviews: createWorkflowReviewRepository(executor, scope),
    examples: createExampleRepository(executor, scope),
    workspaceTemplates: createWorkspaceTemplateRepository(executor, scope),
    builderDrafts: createBuilderDraftRepository(executor, scope),
    builderPresence: createBuilderPresenceRepository(executor, scope),
    samples: createSampleRepository(executor, scope),
    sampleCaptures: createSampleCaptureRepository(executor, scope),
    testCases: createTestCaseRepository(executor, scope),
    waitpoints: createWaitpointRepository(executor, scope),
    childRuns: createChildRunRepository(executor, scope),
  };
}
