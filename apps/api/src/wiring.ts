import { createHash, randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import {
  createGuardedFetch,
  createSsrfGuardedAgent,
  exchange,
  exchangeAuthorizationCode,
  fetchClientCredentialsToken,
  listMcpTools,
  verifyApprovalLink,
  type ExchangeOptions,
  type KekSealer,
  type ErrorReporter,
  createStripeClient,
} from '@relay/clients';
import { failoverBuckets } from '@relay/adapters-redis';
import type { EventBus, RateLimitBuckets } from '@relay/platform';
import { UpstreamError } from '@relay/engine';
import { createTotpVault } from './lib/totp-vault.js';
import { newToken } from './lib/tokens.js';
import type { Kysely } from 'kysely';
import {
  createAccessRepository,
  createSecurityAcceptanceRepository,
  createAiBudgetRepository,
  createAiDriftRepository,
  createAiHealthRepository,
  createMembersRepository,
  createApiKeyRepository,
  createAuditReadRepository,
  createAuditRepository,
  createAccountTokenRepository,
  createTermsAcceptanceRepository,
  createEmailOutboxRepository,
  createSimulationSpendRepository,
  createKnowledgeBaseRepository,
  createApprovalPolicyRepository,
  createApprovalRepository,
  createAiRunKeyRepository,
  createSecretReader,
  createSecretRepository,
  createConnectionGrantRepository,
  createConnectionRepository,
  createSlackLinkRepository,
  createDemoRepository,
  createTeamsLinkRepository,
  createTeamsConversationRepository,
  createIntegrationRepository,
  createHierarchyRepository,
  createRepositories,
  createWorkflowGitSourceRepository,
  createWorkflowSecretBindingRepository,
  createWorkflowRepository,
  createRecoveryRepository,
  createWebhookRepository,
  createSpendAnomalyRepository,
  createAiInsightDigestRepository,
  createAiInsightRepository,
  createWebhookDeriveRepository,
  createApprovalSlaRepository,
  createPostgresEventBus,
  createTenantLookupRepository,
  setWorkspace,
  DEFAULT_SCOPE,
  type Repositories,
  type ConnectionRepository,
  type UnitOfWork,
  type UnitOfWorkHooks,
  createUnitOfWork,
  type UnitOfWorkOptions,
  createSettingsRepository,
  createEvalRunRepository,
  createEvalSuiteRepository,
  isDatabaseFailure,
  pingDatabase,
  toApprovalPageKey,
  toAuditPageKey,
  toRunPageKey,
  toWorkflowPageKey,
  type Database,
  createSessionRepository,
  deleteExpiredSessionsForPolicy,
  createUserRepository,
  createTotpRepository,
  createAccountRepository,
  createAccountExportRepository,
  createLoginThrottleRepository,
  createRateLimitRepository,
  createPurgeRepository,
  createOrgPlanRepository,
  createOrgRepository,
  createOrgInviteRepository,
  createOrgSsoRepository,
  createAccessPolicyRepository,
  createOrgUsageRepository,
  createOperatorRepository,
  createOrgSuspensionRepository,
  createPlanUsageRepository,
  createRunRepository,
  createStepRepository,
  createSupportAccessLookup,
  createSupportGrantRepository,
  createOrgSsoSignInRepository,
  createOperatorUsageRepository,
  createSamlReplayRepository,
  createUsageRepository,
  createMeterReportRepository,
  type StripeUsageMeter,
  createBillingAccountRepository,
  createBillingHoldRepository,
  createBillingRepository,
  createHealthRepository,
  createRetentionRepository,
  MIGRATIONS_DIR,
  type LoginThrottlePolicy,
  type TriggerType,
  type RunEvent,
  newTenantId,
  newWorkflowId,
} from '@relay/db';
import {
  AUDIT_EXPORT_MAX,
  DECISION_LOG_EXPORT_MAX,
  AUDIT_VERIFY_MAX,
  flagOn,
  MAX_PREVIEW_PEOPLE,
  MAX_WAIT_EVENT_DELIVERIES,
  mcpToolNames,
  resolveProfile,
  REVIEW_COMMENTS_MAX,
  STATS_MAX_WINDOW_DAYS,
  teamsBotUrl,
  type AccessPolicyWrite,
  type ApiKeyEnv,
  type Environment,
  type FlagsResponse,
  type IdempotencySupport,
  type WorkspaceRole,
} from '@relay/contract';
import {
  DatabaseFailureError,
  DEFAULT_REDACTION,
  EXTENSION_TYPES,
  PRESENCE_FRESH_SECONDS,
  retryPolicy,
  type Catalog,
  type Embedder,
  type ExtensionCatalog,
  type McpConnectionView,
  type SecretCipher,
} from '@relay/engine';
import { checkCode } from '@relay/code-sandbox';
import { BODY_LIMIT_BYTES, type ApiDeps, type RelayFastify, type RouteRegistrar } from './app.js';
import { sessionCookieRateLimit } from './routes/rate-limit-hooks.js';
import { validateSessionLimits, type DemoSettings } from './config.js';
import { createEventController } from './controllers/event-controller.js';
import { eventRoutes } from './routes/event-routes.js';
import { createEventStreams } from './services/event-stream-service.js';
import { createApprovalController } from './controllers/approval-controller.js';
import { createCatalogController, type CatalogFiles } from './controllers/catalog-controller.js';
import type { TemplateStore } from './lib/template-store.js';
import { createMemoryCache } from './adapters/memory-cache.js';
import { apiKeyLimit, createOrgRatePlans } from './lib/org-rate-plans.js';
import {
  createSandboxController,
  createSandboxLiveController,
} from './controllers/sandbox-controller.js';
import { createTemplateController } from './controllers/template-controller.js';
import { createCancelController } from './controllers/cancel-controller.js';
import { createCompileController } from './controllers/compile-controller.js';
import { createAddonController, type AddonController } from './controllers/addon-controller.js';
import {
  createClientErrorController,
  createHealthController,
  createOpsController,
} from './controllers/ops-controller.js';
import { createRunController } from './controllers/run-controller.js';
import { createWaitReasonController } from './controllers/wait-reason-controller.js';
import { createWaitReasonService } from './services/wait-reason-service.js';
import { waitReasonRoutes } from './routes/wait-reason-routes.js';
import { createStatsController } from './controllers/stats-controller.js';
import { createAiBudgetController } from './controllers/ai-budget-controller.js';
import { aiBudgetRoutes } from './routes/ai-budget-routes.js';
import { createEvalRunController } from './controllers/eval-run-controller.js';
import { createEvalSuiteController } from './controllers/eval-suite-controller.js';
import { evalSuiteRoutes } from './routes/eval-suite-routes.js';
import { knowledgeBaseRoutes } from './routes/knowledge-base-routes.js';
import { createKnowledgeBaseController } from './controllers/knowledge-base-controller.js';
import { createKnowledgeBaseService } from './services/knowledge-base-service.js';
import { createEvalRunService } from './services/eval-run-service.js';
import { createEvalSuiteService } from './services/eval-suite-service.js';
import { spendAnomalyRoutes } from './routes/spend-anomaly-routes.js';
import { aiInsightRoutes } from './routes/ai-insight-routes.js';
import { createSpendAnomalyController } from './controllers/spend-anomaly-controller.js';
import {
  createSpendAnomalySweeper,
  createSpendAnomalyService,
  type SpendAnomalySweeper,
} from './services/spend-anomaly-service.js';
import { createAiSpendForecastController } from './controllers/ai-spend-forecast-controller.js';
import { createAiBudgetService } from './services/ai-budget-service.js';
import { createTriggerController } from './controllers/trigger-controller.js';
import { createWorkflowController } from './controllers/workflow-controller.js';
import type { Logger } from './observability/logger.js';
import type { ApiMetrics } from './observability/metrics.js';
import { createSecurityEvents } from './observability/security-events.js';
import {
  createRateLimiter,
  DEFAULT_RATE_LIMITS,
  type RateLimitPolicy,
} from './lib/rate-limiter.js';
import { mapDatabaseFailures } from './adapters/rate-limit-buckets.js';
import { approvalRoutes } from './routes/approval-routes.js';
import { cancelRoutes } from './routes/cancel-routes.js';
import { compileRoutes } from './routes/compile-routes.js';
import { addonPlatformRoutes } from './routes/addon-platform-routes.js';
import {
  opsClientErrorRoutes,
  opsFlagsRoutes,
  opsHealthRoutes,
  opsRoutes,
} from './routes/ops-routes.js';
import { createClientErrorService } from './services/client-error-service.js';
import { createHealthService } from './services/health-service.js';
import { runRoutes } from './routes/run-routes.js';
import {
  aiSpendForecastRoutes,
  aiSpendRoutes,
  failureStatsRoutes,
  statsRoutes,
  workflowStatsRoutes,
} from './routes/stats-routes.js';
import { manualTriggerRoutes, webhookRoutes } from './routes/trigger-routes.js';
import { catalogRoutes, workflowDiscoveryRoutes } from './routes/catalog-routes.js';
import { sandboxLiveRoutes, sandboxRoutes } from './routes/sandbox-routes.js';
import { templateRoutes } from './routes/template-routes.js';
import { createInputChecker } from './lib/input-check.js';
import { workflowRoutes, workflowValidateRoutes } from './routes/workflow-routes.js';
import { createApiKeyAuth } from './services/api-key-auth-service.js';
import { createApiKeyService } from './services/api-key-service.js';
import { createSecretService } from './services/secret-service.js';
import {
  createConnectionService,
  type ConnectionProbe,
  type ConnectionTokenProbe,
  type McpToolsProbe,
} from './services/connection-service.js';
import { createSecretController } from './controllers/secret-controller.js';
import { createConnectionController } from './controllers/connection-controller.js';
import { createConnectionConsentController } from './controllers/connection-consent-controller.js';
import {
  createConnectionConsentService,
  type CodeExchange,
} from './services/connection-consent-service.js';
import { secretRoutes } from './routes/secret-routes.js';
import { connectionRoutes } from './routes/connection-routes.js';
import { createSlackLinkService } from './services/slack-link-service.js';
import { createSlackInteractionController } from './controllers/slack-interaction-controller.js';
import { createSlackLinkController } from './controllers/slack-link-controller.js';
import { slackLinkRoutes } from './routes/slack-link-routes.js';
import { emailApprovalLinkRoutes } from './routes/email-approval-link-routes.js';
import { createEmailApprovalLinkController } from './controllers/email-approval-link-controller.js';
import { createEmailApprovalLinkService } from './services/email-approval-link-service.js';
import { slackInteractionRoutes, type SlackResponder } from './routes/slack-interaction-routes.js';
import { billingWebhookRoutes } from './routes/billing-webhook-routes.js';
import { createBillingWebhookController } from './controllers/billing-webhook-controller.js';
import { createStripeWebhookService } from './services/stripe-webhook-service.js';
import {
  createSlackInteractionService,
  type SlackClick,
} from './services/slack-interaction-service.js';
import { createTeamsActivityService } from './services/teams-activity-service.js';
import { createTeamsPressService, type TeamsPress } from './services/teams-press-service.js';
import { inDefaultWorkspace, inWorkspaceOf } from './tenancy/inbound.js';
import { fail } from './services/result.js';
import type { AuthTrail } from './lib/audit-source.js';
import { createTeamsLinkService } from './services/teams-link-service.js';
import { createDemoController } from './controllers/demo-controller.js';
import { createTeamsLinkController } from './controllers/teams-link-controller.js';
import { demoRoutes } from './routes/demo-routes.js';
import { teamsLinkRoutes } from './routes/teams-link-routes.js';
import { teamsConversationRoutes } from './routes/teams-conversation-routes.js';
import { createTeamsConversationController } from './controllers/teams-conversation-controller.js';
import { createTeamsConversationService } from './services/teams-conversation-service.js';
import { createTeamsActivityController } from './controllers/teams-activity-controller.js';
import { teamsActivityRoutes, type TeamsTokenVerifier } from './routes/teams-activity-routes.js';
import { createBotFrameworkVerifier } from './lib/bot-framework-token.js';
import { integrationRoutes } from './routes/integration-routes.js';
import { createIntegrationController } from './controllers/integration-controller.js';
import { createIntegrationService, type SpecFetcher } from './services/integration-service.js';
import { createSpecFetcher } from './spec-fetcher.js';
import { shutdownSignal } from './shutdown-signal.js';
import {
  createSpecImporter,
  IMPORT_WORKER_LIMITS,
  type SpecImporter,
} from './openapi-import-worker.js';
import { createWebhookService } from './services/webhook-service.js';
import { createWebhookController } from './controllers/webhook-controller.js';
import { webhookEndpointRoutes } from './routes/webhook-routes.js';
import { createApiKeyController } from './controllers/api-key-controller.js';
import { apiKeyRoutes } from './routes/api-key-routes.js';
import { createAuthController } from './controllers/auth-controller.js';
import { createOidcController, SAML_FLOW_COOKIES } from './controllers/oidc-controller.js';
import type { OidcProvider } from './lib/oidc-client.js';
import { createInFlight } from './services/auth-audit.js';
import { createOidcLoginService } from './services/oidc-login-service.js';
import { createArgon2Hasher, type PasswordHasher } from './lib/password.js';
import { authRoutes } from './routes/auth-routes.js';
import { accountRoutes } from './routes/account-routes.js';
import { accessRoutes } from './routes/access-routes.js';
import { createAccessController } from './controllers/access-controller.js';
import { createAccountEmailService } from './services/account-email-service.js';
import { createOrgInviteService } from './services/org-invite-service.js';
import { DEFAULT_TERMS_VERSION } from './services/terms-service.js';
import { createSignupService } from './services/signup-service.js';
import { createSignupGuard, type SignupGuardDeps } from './services/signup-guard.js';
import { loadDisposableDomains } from './lib/disposable-domains.js';
import { createAccountController } from './controllers/account-controller.js';
import { createAccountService } from './services/account-service.js';
import { createAccountExportService, runAccountSweeps } from './services/account-export-service.js';
import { createProviderSignInService } from './services/provider-sign-in-service.js';
import { createProviderController } from './controllers/provider-controller.js';
import { providerRoutes } from './routes/provider-routes.js';
import type { SignInProviderClient } from './lib/sign-in-providers.js';
import { createTotpEnrolmentService } from './services/totp-enrolment-service.js';
import { orgRoutes } from './routes/org-routes.js';
import { orgSsoRoutes } from './routes/org-sso-routes.js';
import { installAccessRoutes, orgAccessRoutes } from './routes/access-policy-routes.js';
import { createAccessPolicyController } from './controllers/access-policy-controller.js';
import { createAccessPolicyService } from './services/access-policy-service.js';
import {
  createLoginService,
  DEFAULT_LOGIN_THROTTLE,
  DEFAULT_SESSION_LIFETIMES,
  type SessionLifetimes,
} from './services/login-service.js';
import { roleAllows, type AccessResolver } from './lib/permissions.js';
import { createSessionAuth } from './services/session-auth-service.js';
import { createAccessService } from './services/access-service.js';
import { createApprovalService, type ApprovalService } from './services/approval-service.js';
import { createApprovalReceiptService } from './services/approval-receipt-service.js';
import { createApprovalPolicyService } from './services/approval-policy-service.js';
import { createApprovalPolicyController } from './controllers/approval-policy-controller.js';
import { approvalPolicyRoutes, approvalPreviewRoutes } from './routes/approval-policy-routes.js';
import { createApprovalPreviewService } from './services/approval-preview-service.js';
import { createApprovalPreviewController } from './controllers/approval-preview-controller.js';
import { createRetryPolicyService } from './services/retry-policy-service.js';
import { createRetryPolicyController } from './controllers/retry-policy-controller.js';
import { retryPolicyRoutes } from './routes/retry-policy-routes.js';
import { stepRetryRoutes } from './routes/step-retry-routes.js';
import { createStepRetryController } from './controllers/step-retry-controller.js';
import { createStepRetryService } from './services/step-retry-service.js';
import { createPromptService } from './services/prompt-service.js';
import { createPromptController } from './controllers/prompt-controller.js';
import { promptRoutes } from './routes/prompt-routes.js';
import { createGitSourceService } from './services/git-source-service.js';
import { createWorkflowReviewService } from './services/workflow-review-service.js';
import { createWorkflowReviewController } from './controllers/workflow-review-controller.js';
import { workflowReviewRoutes } from './routes/workflow-review-routes.js';
import { createGitSourceController } from './controllers/git-source-controller.js';
import { gitSourceRoutes } from './routes/git-source-routes.js';
import { createExampleService } from './services/example-service.js';
import { createExampleController } from './controllers/example-controller.js';
import { exampleRoutes } from './routes/example-routes.js';
import { createSecretBindingService } from './services/secret-binding-service.js';
import { createSecretBindingController } from './controllers/secret-binding-controller.js';
import { secretBindingRoutes } from './routes/secret-binding-routes.js';
import { createWorkspaceTemplateService } from './services/workspace-template-service.js';
import { createWorkspaceTemplateController } from './controllers/workspace-template-controller.js';
import { workspaceTemplateRoutes } from './routes/workspace-template-routes.js';
import { createPromotionService } from './services/promotion-service.js';
import { createPromotionController } from './controllers/promotion-controller.js';
import { promotionRoutes } from './routes/promotion-routes.js';
import { createCancelService } from './services/cancel-service.js';
import { createLimitsSweeper, type LimitsSweeper } from './services/limits-sweeper-service.js';
import { createDemoSweep, type DemoSweep } from './services/demo-sweep-service.js';
import {
  createApprovalExpirySweeper,
  type ApprovalExpirySweeper,
} from './services/approval-expiry-service.js';
import {
  createApprovalReminderSweeper,
  type ApprovalReminderSweeper,
} from './services/approval-reminder-service.js';
import { createCompileService, type CompileFn } from './services/compile-service.js';
import { gatedCompile, type OperatorKeyGate } from './services/operator-ai-key.js';
import type { ByokService } from './services/byok-service.js';
import { createDescribeDraftService } from './services/describe-draft-service.js';
import { createSandboxLiveService } from './services/sandbox-live-service.js';
import { createSandboxService } from './services/sandbox-service.js';
import { createTemplateService } from './services/template-service.js';
import { connectionDeclarations, createRerunPreviewService } from './services/rerun-preview.js';
import { createRunService } from './services/run-service.js';
import { createStatsService } from './services/stats-service.js';
import { createAiSpendForecastService } from './services/ai-spend-forecast-service.js';
import { createAiInsightService, type AiInsightService } from './services/ai-insight-service.js';
import { createInsightWorder } from './services/insight-wording-service.js';
import type { RouteChat } from './lib/insight-wording.js';
import {
  createAiInsightDigestService,
  createInsightDigestSweeper,
  type InsightDigestSweeper,
} from './services/ai-insight-digest-service.js';
import { createAiInsightController } from './controllers/ai-insight-controller.js';
import { createReadinessService, type DrainState } from './services/readiness-service.js';
import { createDemoService } from './services/demo-service.js';
import { createTriggerService, type TriggerService } from './services/trigger-service.js';
import { pinnedOperationReads, simulationOperationReads } from './services/operation-reads.js';
import { knowledgeBaseReads } from './services/knowledge-base-reads.js';
import { createWorkflowService } from './services/workflow-service.js';
import { deriveCatalog, outputFieldsOf } from './lib/catalog-schema.js';
import { CATALOG_UI } from './lib/catalog-ui.js';
import { createVersionController } from './controllers/version-controller.js';
import { versionRoutes } from './routes/version-routes.js';
import { createBuilderController } from './controllers/builder-controller.js';
import { createScheduleController } from './controllers/schedule-controller.js';
import { builderRoutes } from './routes/builder-routes.js';
import { builderPresenceRoutes } from './routes/builder-presence-routes.js';
import { intakeHoldRoutes } from './routes/intake-hold-routes.js';
import { createIntakeHoldController } from './controllers/intake-hold-controller.js';
import { createIntakeHoldService } from './services/intake-hold-service.js';
import { createBuilderPresenceController } from './controllers/builder-presence-controller.js';
import { createBuilderPresenceService } from './services/builder-presence-service.js';
import { stepCommentRoutes } from './routes/step-comment-routes.js';
import { createStepCommentController } from './controllers/step-comment-controller.js';
import { createStepCommentService } from './services/step-comment-service.js';
import { sampleRoutes } from './routes/sample-routes.js';
import { createSampleController } from './controllers/sample-controller.js';
import { createSampleService } from './services/sample-service.js';
import {
  isStorageTimeout,
  type StorageGate,
  type StorageRepositories,
} from './services/plan-gate.js';
import { createOrgStorageTotals, type OrgStorageTotal } from './lib/org-storage-totals.js';
import { captureRoutes, sampleCaptureRoutes } from './routes/sample-capture-routes.js';
import { createSampleCaptureController } from './controllers/sample-capture-controller.js';
import { createSampleCaptureService } from './services/sample-capture-service.js';
import { testCaseRoutes } from './routes/test-case-routes.js';
import { createTestCaseController } from './controllers/test-case-controller.js';
import { createTestCaseService } from './services/test-case-service.js';
import { scheduleRoutes } from './routes/schedule-routes.js';
import { createRerunController } from './controllers/rerun-controller.js';
import { rerunRoutes } from './routes/rerun-routes.js';
import { createRecoveryController } from './controllers/recovery-controller.js';
import { createWaitpointController } from './controllers/waitpoint-controller.js';
import { recoveryRoutes } from './routes/recovery-routes.js';
import { waitpointRoutes } from './routes/waitpoint-routes.js';
import { createRecoveryService, type RecoveryService } from './services/recovery-service.js';
import { createWaitpointService } from './services/waitpoint-service.js';
import { DEFAULT_STEP_CEILING } from '@relay/sandbox';
import { bulkActionRoutes } from './routes/bulk-action-routes.js';
import { createRetentionController } from './controllers/retention-controller.js';
import { createBillingController } from './controllers/billing-controller.js';
import { createSettingsController } from './controllers/settings-controller.js';
import { createMembersController } from './controllers/members-controller.js';
import { createOrgController } from './controllers/org-controller.js';
import { createOrgSsoController } from './controllers/org-sso-controller.js';
import { inviteAcceptanceRoute, membersRoutes } from './routes/members-routes.js';
import { createMembersService, type MembersService } from './services/members-service.js';
import { createOrgService } from './services/org-service.js';
import { createOrgSsoService } from './services/org-sso-service.js';
import { createTxtResolver, type TxtLookup } from './lib/dns-txt.js';
import {
  createOrgProviderFactory,
  createOrgSamlProviderFactory,
  type OrgProviderFactory,
} from './lib/org-sso-providers.js';
import { createOrgSsoLoginController } from './controllers/org-sso-login-controller.js';
import { orgSsoLoginRoutes } from './routes/org-sso-login-routes.js';
import { samlRoutes } from './routes/saml-routes.js';
import { createSamlProvider, orgSamlSp, type SamlSettings } from './lib/saml-client.js';
import { createOrgSsoLoginService } from './services/org-sso-login-service.js';
import { createHierarchyController } from './controllers/hierarchy-controller.js';
import { hierarchyRoutes } from './routes/hierarchy-routes.js';
import { createHierarchyService } from './services/hierarchy-service.js';
import { featuresRoutes } from './routes/features-routes.js';
import { settingsRoutes } from './routes/settings-routes.js';
import { setupRoutes } from './routes/setup-routes.js';
import { createSetupService } from './services/setup-service.js';
import { createSetupController } from './controllers/setup-controller.js';
import { createSettingsService, type SettingsEnv } from './services/settings-service.js';
import { retentionRoutes } from './routes/retention-routes.js';
import { billingRoutes } from './routes/billing-routes.js';
import { operatorRoutes } from './routes/operator-routes.js';
import { createOperatorController } from './controllers/operator-controller.js';
import { createOperatorService } from './services/operator-service.js';
import { createSupportAccessController } from './controllers/support-access-controller.js';
import { createSupportAccessService } from './services/support-access-service.js';
import { supportAccessRoutes } from './routes/support-access-routes.js';
import { createErasureController } from './controllers/erasure-controller.js';
import { erasureRoutes } from './routes/erasure-routes.js';
import { createErasureService } from './services/erasure-service.js';
import { createBillingService, type BillingGateway } from './services/billing-service.js';
import { createUsageRollupJob, type UsageRollupJob } from './services/usage-rollup-service.js';
import { createMeterReporter } from './services/meter-report-service.js';
import {
  createRetentionJob,
  createRetentionService,
  type RetentionJob,
} from './services/retention-service.js';
import { createBulkActionController } from './controllers/bulk-action-controller.js';
import {
  createBulkActionService,
  createBulkProcessor,
  type BulkProcessor,
} from './services/bulk-action-service.js';
import { createFailureRouter, type FailureRouteOutcome } from './services/failure-router.js';
import { createChildRunRouter, type ChildRunRouter } from './services/child-run-router.js';
import { createBuilderService } from './services/builder-service.js';
import { createScheduleService, type ScheduleService } from './services/schedule-service.js';
import { auditRoutes } from './routes/audit-routes.js';
import { providerKeyRoutes } from './routes/provider-key-routes.js';
import { aiRouteRoutes } from './routes/ai-route-routes.js';
import { aiRunKeyRoutes } from './routes/ai-run-key-routes.js';
import { aiDefaultRouteRoutes } from './routes/ai-default-route-routes.js';
import { createAiDefaultRouteController } from './controllers/ai-default-route-controller.js';
import { createAiDefaultRouteService } from './services/ai-default-route-service.js';
import { aiRouteGateRoutes } from './routes/ai-route-gate-routes.js';
import { createAiRouteGateController } from './controllers/ai-route-gate-controller.js';
import { createAiRouteGateService } from './services/ai-route-gate-service.js';
import { gatewayKeyRoutes } from './routes/gateway-key-routes.js';
import { createAiRunKeyController } from './controllers/ai-run-key-controller.js';
import {
  createAiRunKeyService,
  RUN_KEY_LEASE_SECONDS,
  type AiRunKeyService,
} from './services/ai-run-key-service.js';
import { createAiRouteController } from './controllers/ai-route-controller.js';
import { createAiRouteService, type AiRouteService } from './services/ai-route-service.js';
import { providerConnectionRoutes } from './routes/provider-connection-routes.js';
import { decisionLogRoutes } from './routes/decision-log-routes.js';
import { approvalSlaRoutes } from './routes/approval-sla-routes.js';
import { createApprovalSlaController } from './controllers/approval-sla-controller.js';
import { createApprovalSlaService } from './services/approval-sla-service.js';
import { createDecisionLogController } from './controllers/decision-log-controller.js';
import { createDecisionLogService } from './services/decision-log-service.js';
import {
  securityAcceptanceRoutes,
  securityPostureRoutes,
} from './routes/security-posture-routes.js';
import {
  createSecurityAcceptanceController,
  createSecurityPostureController,
} from './controllers/security-posture-controller.js';
import { createSecurityAcceptanceService } from './services/security-acceptance-service.js';
import { createSecurityPostureService } from './services/security-posture-service.js';
import { workflowRiskRoutes } from './routes/workflow-risk-routes.js';
import { createWorkflowRiskController } from './controllers/workflow-risk-controller.js';
import { createWorkflowRiskService } from './services/workflow-risk-service.js';
import { aiHealthRoutes } from './routes/ai-health-routes.js';
import { createAiHealthController } from './controllers/ai-health-controller.js';
import { createAiHealthService } from './services/ai-health-service.js';
import { createAiDriftSweeper, type AiDriftSweeper } from './services/ai-drift-service.js';
import type { GroupRoles } from './lib/oidc-presets.js';
import { aiRequestRoutes } from './routes/ai-request-routes.js';
import { createProviderKeyController } from './controllers/provider-key-controller.js';
import { createGatewayKeyController } from './controllers/gateway-key-controller.js';
import { createAiRequestController } from './controllers/ai-request-controller.js';
import { createAiRequestService } from './services/ai-request-service.js';
import { createAiCaptureService } from './services/ai-capture-service.js';
import type { ProviderConnectionAudit } from './lib/provider-connection-audit.js';
import { createProviderConnectionAudit } from './services/provider-connection-audit.js';
import { createProviderKeyService } from './services/provider-key-service.js';
import { createGatewayKeyService } from './services/gateway-key-service.js';
import type { GatewayAdmin } from './adapters/gateway-admin-client.js';
import { createAuditController } from './controllers/audit-controller.js';
import { createAuditReadService } from './services/audit-read-service.js';
import {
  currentScope,
  currentWorkspaceId,
  DEFAULT_TENANT,
  runAsTenant,
  tenancyMode,
  tenantOrDefault,
} from './tenancy/request-tenant.js';

/** How often the api looks for expired gates; expiry is minutes at the least, so 15 s is close. */
export const APPROVAL_EXPIRY_SWEEP_MS = 15_000;
/** How long a parked call_workflow step waits, at most, for the router to start its child. */
export const CHILD_RUN_POLL_MS = 1000;
/** Reminders are five minutes apart at the least, so a 30 s sweep is close enough. */
export const APPROVAL_REMINDER_SWEEP_MS = 30_000;
// The anomaly job judges yesterday; hourly passes catch midnight within the hour (REQ-598).
export const SPEND_ANOMALY_SWEEP_MS = 3_600_000;
export const AI_DRIFT_SWEEP_MS = 3_600_000;
// A week to update a card before new runs stop (REQ-773, D-2076).
const BILLING_GRACE_DAYS = 7;
// Checkout and Portal sessions answer in well under a second; a hung call shouldn't hold a request.
const STRIPE_TIMEOUT_MS = 10_000;
// The digest covers the week that ended on Monday; hourly checks catch it within the hour (REQ-599).
export const INSIGHT_DIGEST_SWEEP_MS = 3_600_000;

// exactOptionalPropertyTypes: pass the key only when there's a value.
function metricsDep(metrics: Pick<ApiMetrics, 'runCancelled'> | undefined): {
  metrics?: Pick<ApiMetrics, 'runCancelled'>;
} {
  return metrics === undefined ? {} : { metrics };
}

/** Publish's compile check for a code step: the sandbox's own parser, in its own thread. */
async function compileCodeStep(
  source: string,
  language: 'javascript' | 'typescript',
): Promise<string | null> {
  return (await checkCode(source, language))?.message ?? null;
}

/** /ready must answer well inside a probe's usual 1 to 5 s timeout. */
export const READY_PING_TIMEOUT_MS = 1_000;

/** The worker's env defaults for HTTP_MAX_RETRIES, RETRY_BASE_MS and RETRY_CAP_MS (D-012). */
const WORKER_RETRY_DEFAULTS = { httpMaxRetries: 5, retryBaseMs: 2_000, retryCapMs: 30_000 };

export interface Wiring {
  readonly db: Kysely<Database>;
  readonly catalog: Catalog;
  /** Loaded with RELAY_EXT_CATALOG; publish accepts its node types (REQ-207, REQ-497). */
  readonly extension?: ExtensionCatalog | null;
  readonly stepCeiling?: number;
  /** HTTP_MAX_RETRIES, RETRY_BASE_MS, RETRY_CAP_MS as the worker reads them; defaults when unset. */
  readonly retryRule?: {
    readonly httpMaxRetries: number;
    readonly retryBaseMs: number;
    readonly retryCapMs: number;
  };
  readonly logger: Logger;
  /**
   * How a connection check reaches its vendor (REQ-460). Defaults to the SSRF guard with no
   * allowlist, so a check reaches only public addresses; tests pass their own.
   */
  readonly connectionProbe?: ConnectionProbe;
  /** Tests point mcp connection checks at a local server (REQ-470). */
  readonly mcpToolsProbe?: McpToolsProbe;
  readonly connectionTokenProbe?: ConnectionTokenProbe;
  /** OAuth2 consent (REQ-466 part two): RELAY_PUBLIC_URL, and the code exchange tests replace. */
  readonly publicUrl?: string | null;
  /** RELAY_ENVIRONMENT (REQ-590); null or absent when unset. */
  readonly environment?: Environment | null;
  readonly connectionCodeExchange?: CodeExchange;
  /** Slack approvals' settings (REQ-461), from the config; `respond` is replaced in tests. */
  readonly slack?: {
    readonly signingSecret: string;
    readonly publicUrl: string;
    readonly respond?: SlackResponder;
  };
  /** RELAY_OPERATOR_USER_IDS (REQ-780); multi mode only, absent or empty means no operator. */
  readonly operatorUserIds?: readonly string[];
  /** Stripe billing (REQ-771), from the config; absent unless RELAY_BILLING is on. */
  readonly billing?: {
    readonly webhookSecrets: readonly string[];
    /** Checkout and the Portal (REQ-771 part three); absent or null without a Stripe key. */
    readonly checkout?: {
      readonly secretKey: string;
      readonly teamPriceId: string;
      readonly teamYearlyPriceId?: string | null;
      readonly returnUrl: string;
    } | null;
    /** Tests stand in for Stripe; otherwise the client is built from the key. */
    readonly stripe?: BillingGateway;
  };
  /** Email approval links' shared secret (REQ-464), from the config. */
  readonly emailApprovals?: { readonly linkSecret: string };
  /** Teams approvals' bot (REQ-462), from the config; `verifier` is replaced in tests. */
  readonly teams?: {
    readonly appId: string;
    readonly tenantId: string;
    /** The console's address, for the link an unlinked Teams user is offered. */
    readonly publicUrl: string;
    readonly verifier?: TeamsTokenVerifier;
  };
  /** The hosted trial's limits (REQ-486), from the config; set only with RELAY_HOSTED_DEMO on. */
  readonly demo?: DemoSettings | null;
  /** The add-ons on the caller's own key (REQ-653); main.ts builds it only with RELAY_BYOK on. */
  readonly byok?: ByokService;
  /** How a PUT /integrations spec is imported (REQ-493); defaults to a worker thread per import. */
  readonly specImporter?: SpecImporter;
  /** How PUT /integrations fetches a spec URL; defaults to the SSRF guard with no allowlist. */
  readonly specFetcher?: SpecFetcher;
  readonly state: DrainState;
  /** Set when RELAY_KNOWLEDGE_BASE is on: embeds uploaded documents (REQ-475). */
  readonly embedder?: Embedder;
  /** Counts the runs reject and cancel end, and auth failures; absent in tests that don't read them. */
  readonly metrics?: Pick<
    ApiMetrics,
    | 'runCancelled'
    | 'securityEvent'
    | 'rateLimited'
    | 'scheduleFire'
    | 'queueFull'
    | 'bulkItem'
    | 'failureRoute'
    | 'adapterFallback'
  >;
  /** The NL compiler, bound to its model; main.ts passes it only when NL_COMPILER_ENABLED is on. */
  readonly compile?: CompileFn;
  /**
   * Multi mode only (REQ-754): which of the api's own model calls spend the operator's key, so
   * they run only on an org plan that grants it and are booked. A recorded compiler or a mock
   * embedder spends none; single mode passes nothing.
   */
  readonly operatorKeySpend?: {
    /** The compiler's model, when the compiler calls a live model on AI_API_KEY. */
    readonly compileModel: string | null;
    /** EMBEDDINGS_PROVIDER=openai, on the operator's EMBEDDINGS_API_KEY. */
    readonly embeddings: boolean;
  };
  /** What `GET /ops/flags` reports; main.ts passes the config's, tests get the graded defaults. */
  readonly flags?: FlagsResponse;
  /** Which keys this api accepts, `live` or `test` (REQ-212); `test` when absent. */
  readonly apiKeyEnv?: ApiKeyEnv;
  /** Session idle and absolute lifetimes (REQ-211); the config's defaults when absent. */
  readonly sessionLifetimes?: SessionLifetimes;
  /** The startup check of the stored session limits (REQ-436); reads them from the database when absent. */
  readonly validateSessionPolicy?: () => Promise<void>;
  /** Tests without a database stand in for the connection audit rows (REQ-424). */
  readonly providerConnectionAudit?: ProviderConnectionAudit;
  /** Local login's per-account lockout and rate limit (REQ-216); the config's defaults when absent. */
  readonly loginThrottle?: LoginThrottlePolicy;
  /** The hosted trial's demo account email, lowercased (REQ-652); absent or null, none. */
  readonly demoAccountEmail?: string | null;
  /**
   * Queue admission's cap (REQ-261), used only with RELAY_QUEUE_ADMISSION on; main.ts passes the
   * config's, and the default (10,000) applies when absent.
   */
  readonly maxReadyJobs?: number | null;
  /**
   * The intake hold's cap (REQ-385), used only with RELAY_INTAKE_HOLD on; main.ts passes the
   * config's, and the default (10,000) applies when absent.
   */
  readonly maxHeldRuns?: number | null;
  /**
   * A high-priority run's queue credit in ms (REQ-265), used only with RELAY_PRIORITY on; main.ts
   * passes the config's, and the default (60 s) applies when absent.
   */
  readonly priorityOffsetMs?: number | null;
  /** The child-run router's poll (REQ-285); tests shorten it. */
  readonly childRunPollMs?: number;
  /** Request limits (REQ-260), used only with RELAY_RATE_LIMITS on; the defaults when absent. */
  readonly rateLimits?: RateLimitPolicy | null;
  /** REQ-587: Redis buckets, with the Postgres ones as their fallback; Postgres only when absent. */
  readonly redisRateLimitBuckets?: RateLimitBuckets;
  /** REQ-587a: fans the Postgres run feed out over Redis; the stream reads Postgres when absent. */
  readonly fanOutEvents?: (postgres: EventBus<RunEvent>) => EventBus<RunEvent>;
  readonly settingsEnv?: SettingsEnv;
  /** argon2id by default; tests may pass a cheaper one. */
  readonly passwords?: PasswordHasher;
  /** The OIDC provider; main.ts passes it only when RELAY_OIDC_LOGIN is on (REQ-211). */
  readonly oidc?: OidcProvider;
  /** False only with RELAY_OIDC_MFA=idp (REQ-276); absent requires the ID token to show MFA. */
  readonly oidcRequireMfa?: boolean;
  /** The Google Workspace domain and group roles from RELAY_OIDC_* (REQ-472). */
  /** Google and GitHub sign-in clients (REQ-722), built from config by main.ts. */
  readonly signInProviders?: readonly SignInProviderClient[];
  /** RELAY_TERMS_VERSION, which sign-up asks people to accept (REQ-727). */
  readonly termsVersion?: string;
  /** RELAY_ACCESS_MODE's policy, which pins single mode's who-may-join (REQ-729). */
  readonly accessPolicy?: AccessPolicyWrite | null;
  /** Public sign-up (REQ-720, REQ-724): RELAY_SIGNUP and the Turnstile check main.ts builds. */
  readonly signup?: {
    readonly mode: 'open' | 'invite_only';
    readonly captcha: {
      readonly siteKey: string;
      readonly verify: SignupCaptcha['verify'];
      readonly failOpen: boolean;
    } | null;
  };
  readonly oidcPolicy?: {
    /** The install's own issuer, kept off the account page's list of links (REQ-726). */
    readonly issuer?: string;
    readonly hostedDomain?: string;
    readonly groupRoles?: GroupRoles;
  };
  /** TXT lookups for org domain proof (REQ-736); the system resolver unless a test passes one. */
  readonly orgSsoDns?: TxtLookup;
  /** The SAML IdP from RELAY_SAML_*; main.ts passes it only when RELAY_SAML_LOGIN is on (REQ-737). */
  readonly saml?: SamlSettings;
  /** Builds an org's provider (REQ-736 part two); through the SSRF guard unless a test passes one. */
  readonly orgSsoProviders?: OrgProviderFactory;
  /** The AI gateway's admin API; main.ts passes it only when RELAY_AI_GATEWAY is on (REQ-419). */
  readonly aiGateway?: GatewayAdmin;
  /** Chat through a workspace route on the gateway, for worded digests (REQ-599 part three). */
  readonly routeChat?: RouteChat;
  /** Seals secrets; main.ts passes it only when RELAY_SECRETS is on (REQ-223). */
  readonly secretCipher?: SecretCipher;
  /** Seals and opens local users' TOTP secrets under the secrets KEK (REQ-276); raw without it. */
  readonly totpSealer?: KekSealer;
  /** The catalog files as read, for `GET /catalog`; required under the production profile (REQ-222). */
  readonly catalogFiles?: CatalogFiles;
  /** The checked-in templates; main.ts loads them only with RELAY_TEMPLATES on (REQ-341). */
  readonly templates?: TemplateStore;
  /** `GET /events` tuning (REQ-235), used only with RELAY_EVENT_STREAM on; defaults when absent. */
  readonly eventStream?: Partial<EventStreamTuning>;
  /** Bulk cancel and re-run (REQ-232), production only; the config's defaults when absent. */
  readonly bulk?: { readonly maxRuns: number; readonly ratePerSecond: number } | null;
  /**
   * The purge login's data source (REQ-267, DATABASE_PURGE_URL), for erasure; absent without
   * one, and then a retention can't be set and nothing can be erased.
   */
  readonly purgeDb?: Kysely<Database>;
  /** Runs a subject erasure takes per call (RELAY_PURGE_BATCH); the default when absent. */
  readonly purgeBatch?: number;
  /** Migration names System health expects applied (REQ-375); the bundled files when absent. */
  readonly knownMigrations?: readonly string[];
  /** What System health says about this process (REQ-433); unset version and no KEK when absent. */
  readonly instance?: {
    readonly version: string | null;
    readonly secretsKek: 'env' | 'file' | 'off';
    readonly previousKeks: number;
    /** Where this process sends traces and errors (REQ-474); left out of the block when absent. */
    readonly telemetry?: {
      readonly tracing: boolean;
      readonly otlpPreset: 'datadog' | 'grafana' | 'honeycomb' | null;
      readonly errorReporting: boolean;
      readonly errorEnvironment: string | null;
    };
  };
  /** Sentry (REQ-474); console errors go through it. Null or absent with SENTRY_DSN unset. */
  readonly errors?: ErrorReporter | null;
  /**
   * DATABASE_HOLD_CAP_MS (REQ-746, D-2101), absent when off. `cancelDb` is a one-connection pool
   * of its own, so the cancel never waits behind the transactions holding the main pool.
   */
  readonly holdCap?: { readonly ms: number; readonly cancelDb: Kysely<Database> };
}

/** The migrations shipped with @relay/db, as node-pg-migrate names them (no extension). */

// Discovery, keys and the code exchange at an org's own provider (REQ-736), each bounded.
const ORG_SSO_TIMEOUT_MS = 10_000;
export function bundledMigrations(): string[] {
  return readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .map((f) => f.slice(0, -'.sql'.length))
    .sort();
}

/** Queue admission's default cap (REQ-261, D-400), as RELAY_MAX_READY_JOBS defaults. */
export const DEFAULT_MAX_READY_JOBS = 10_000;
/** RELAY_MAX_HELD_RUNS's default (REQ-385). */
export const DEFAULT_MAX_HELD_RUNS = 10_000;
/** A held workflow's refusal asks for longer than queue_full's: a hold lasts minutes, not polls. */
export const HELD_FULL_RETRY_AFTER_SECONDS = 300;
/** RELAY_PRIORITY_OFFSET_SECONDS's default, in ms (REQ-265, D-404). */
export const DEFAULT_PRIORITY_OFFSET_MS = 60_000;
/** What a queue_full refusal asks the caller to wait: about one worker poll cycle under load. */
export const QUEUE_FULL_RETRY_AFTER_SECONDS = 30;
/** RELAY_PURGE_BATCH's default. */
export const DEFAULT_PURGE_BATCH = 500;

/** RELAY_BULK_MAX_RUNS and RELAY_BULK_RATE_PER_SECOND's defaults. */
export const DEFAULT_BULK = { maxRuns: 1_000, ratePerSecond: 10 } as const;
/** The bulk processor ticks once a second, so the per-tick cap is the per-second rate. */
export const BULK_TICK_MS = 1_000;

/** How the SSE stream polls, how many it holds, and how often it pings and re-checks. */
export interface EventStreamTuning {
  readonly pollMs: number;
  readonly maxStreams: number;
  readonly maxPerCaller: number;
  readonly maxReplay: number;
  readonly maxUnsentBytes: number;
  readonly heartbeatMs: number;
  readonly recheckMs: number;
}

export const DEFAULT_EVENT_STREAM: EventStreamTuning = {
  pollMs: 1_000,
  maxStreams: 500,
  // A console user with a few tabs fits; one key can't take every slot.
  maxPerCaller: 20,
  maxReplay: 10_000,
  maxUnsentBytes: 1_048_576,
  heartbeatMs: 15_000,
  // The plan's 60 s: a revoked key or ended session loses its stream within a minute.
  recheckMs: 60_000,
};

function gradedDefaults(): FlagsResponse {
  const res = resolveProfile({}, 'api');
  if (!res.ok) throw new Error('the empty env must resolve to the graded defaults');
  return { profile: res.profile, flags: [...res.flags] };
}

/**
 * The request's workspace (REQ-710), ws_default in single mode (D1, D-282, D-291). Every api transaction also
 * sets relay.workspace_id, which the RLS policies hold the api's database role to (REQ-219,
 * D-287); the repositories filter by the same scope.
 */
function apiHooks(
  logger: Logger,
  holdCap?: Wiring['holdCap'],
): UnitOfWorkOptions & { readonly workspaceId: () => string } {
  return {
    // Read per transaction: the request's own workspace, or ws_default in single mode (REQ-712).
    workspaceId: currentWorkspaceId,
    onRollbackError: (err: unknown) => {
      logger.warn({ err }, 'rollback failed');
    },
    onDeadlockRetry: (err: unknown) => {
      logger.warn({ err }, 'deadlock, retrying the transaction once');
    },
    ...(holdCap === undefined
      ? {}
      : {
          holdCapMs: holdCap.ms,
          holdCapCancelDb: holdCap.cancelDb,
          onHoldCapCancelError: (err: unknown) => {
            logger.warn({ err }, 'hold cap cancel failed; the transaction still rolls back');
          },
        }),
  };
}

/**
 * The limits sweeper (REQ-234, D-381), over the same scoped unit of work and cancel service as
 * POST /runs/{id}/cancel. main.ts starts it only when `config.limits` is set.
 */
export function wireLimitsSweeper(w: {
  readonly db: Kysely<Database>;
  readonly logger: Logger;
  readonly metrics?: Pick<ApiMetrics, 'runCancelled'>;
  readonly limits: { readonly queueTtlSeconds: number; readonly sweepMs: number };
  /** RELAY_INTAKE_HOLD on (REQ-385): the queue TTL skips held runs. */
  readonly intakeHold?: boolean;
}): LimitsSweeper {
  const uow = createUnitOfWork(
    w.db,
    (ex) => createRepositories(ex, currentScope()),
    apiHooks(w.logger),
  );
  return createLimitsSweeper({
    uow,
    cancel: createCancelService({ uow, ...metricsDep(w.metrics) }),
    queueTtlSeconds: w.limits.queueTtlSeconds,
    ...(w.intakeHold === true ? { intakeHold: true } : {}),
    everyMs: w.limits.sweepMs,
    batch: 100,
    log: w.logger,
  });
}

/**
 * The daily usage rollup (REQ-751, D-2072): unscoped, since an org's counters span its
 * workspaces; the database functions it calls run as owner. main.ts starts it only when
 * `config.usageMetering` is set.
 */
export function wireUsageRollupJob(w: {
  readonly db: Kysely<Database>;
  readonly logger: Logger;
  readonly everyMs: number;
  /** Stripe metering (REQ-772): the key and each meter's Stripe event name. */
  readonly meters?: {
    readonly secretKey: string;
    readonly events: Readonly<Partial<Record<StripeUsageMeter, string>>>;
  };
}): UsageRollupJob {
  return createUsageRollupJob({
    usage: createUsageRepository(w.db),
    everyMs: w.everyMs,
    log: w.logger,
    ...(w.meters === undefined
      ? {}
      : {
          reporter: createMeterReporter({
            reports: createMeterReportRepository(w.db),
            gateway: createStripeClient({
              secretKey: w.meters.secretKey,
              timeoutMs: STRIPE_TIMEOUT_MS,
              signal: shutdownSignal,
            }),
            events: w.meters.events,
            log: w.logger,
          }),
        }),
  });
}

/**
 * The retention job (REQ-267, D-328): reads the setting and audits through the api's own scoped
 * unit of work, and deletes through the purge role's pool. main.ts starts it only when
 * `config.retention` is set, which needs the production profile and RELAY_RETENTION on.
 */
export function wireRetentionJob(w: {
  readonly db: Kysely<Database>;
  readonly purgeDb: Kysely<Database>;
  readonly logger: Logger;
  readonly metrics?: Pick<ApiMetrics, 'runsPurged'>;
  readonly retention: { readonly batch: number; readonly everyMs: number };
}): RetentionJob {
  // The purge repository scopes its own batches because the purge role crosses workspaces.
  const purgeUow = createUnitOfWork(w.purgeDb, (ex) => ({
    purge: createPurgeRepository(ex, currentScope()),
  }));
  return createRetentionJob({
    apiUow: createUnitOfWork(
      w.db,
      (ex) => ({
        ...createRepositories(ex, currentScope()),
        plans: createOrgPlanRepository(ex, currentScope()),
      }),
      apiHooks(w.logger),
    ),
    purgeUow,
    purgePrismBatch: async (days, limit) => {
      const result = await purgeUow.transaction(async ({ purge }) => ({
        ok: true,
        full: await purge.purgePrismBatch(days, limit),
      }));
      return result.full;
    },
    workspaceId: currentWorkspaceId,
    batch: w.retention.batch,
    everyMs: w.retention.everyMs,
    log: w.logger,
    ...(w.metrics === undefined ? {} : { metrics: w.metrics }),
  });
}

/**
 * The hosted trial's sweep (REQ-486 part three, D-1457): reads the trial's tables and audits
 * through the api's scoped unit of work, cancels through the run cancel path, and erases through
 * the purge role's pool. main.ts starts it only with the trial on and a purge login set.
 */
export function wireDemoSweep(w: {
  readonly db: Kysely<Database>;
  readonly purgeDb: Kysely<Database>;
  readonly logger: Logger;
  readonly metrics?: Pick<ApiMetrics, 'runCancelled'>;
  readonly everyMs: number;
}): DemoSweep {
  const uow = createUnitOfWork(
    w.db,
    (ex) => createRepositories(ex, currentScope()),
    apiHooks(w.logger),
  );
  return createDemoSweep({
    apiUow: createUnitOfWork(
      w.db,
      (ex) => ({
        demo: createDemoRepository(ex, currentScope()),
        audit: createAuditRepository(ex, currentScope()),
      }),
      apiHooks(w.logger),
    ),
    purgeUow: createUnitOfWork(w.purgeDb, (ex) => ({
      purge: createPurgeRepository(ex, currentScope()),
    })),
    cancel: createCancelService({ uow, ...metricsDep(w.metrics) }),
    workspaceId: DEFAULT_SCOPE.workspaceId,
    batch: 100,
    everyMs: w.everyMs,
    log: w.logger,
  });
}

/**
 * The change feed relay's repositories (REQ-235): unscoped, since the relay reads every
 * workspace's events, plus what each consumer needs. main.ts and the tests both build them here.
 */
/**
 * Per-tenant secret bindings (REQ-384): production only, on top of the secrets store. One test
 * for the api and main.ts's change feed, so a failure handler's repositories can't drift from it.
 */
export function secretBindingsEnabled(
  profile: string,
  flags: Parameters<typeof flagOn>[0],
): boolean {
  return (
    profile === 'production' &&
    flagOn(flags, 'RELAY_SECRETS') &&
    flagOn(flags, 'RELAY_SECRET_BINDINGS')
  );
}

export function changeFeedRepositories(opts: {
  readonly secrets: boolean;
  readonly connections?: boolean;
  /** RELAY_SECRET_BINDINGS (REQ-384): a handler run keeps its failed run's tenant. */
  readonly secretBindings?: boolean;
}) {
  return (ex: Kysely<Database>) => ({
    ...createRepositories(ex),
    webhookDerive: createWebhookDeriveRepository(ex),
    // The failure router (REQ-238) inserts a handler run in the failed run's own workspace.
    failureRoutes: async (workspaceId: string) => {
      await setWorkspace(ex, workspaceId);
      const scope = { workspaceId };
      return {
        ...createRepositories(ex, scope),
        ...(opts.secrets ? { secrets: createSecretRepository(ex, scope) } : {}),
        ...(opts.connections === true
          ? { connections: createConnectionRepository(ex, scope) }
          : {}),
        ...(opts.secretBindings === true
          ? {
              apiKeys: createApiKeyRepository(ex, scope),
              secretBindings: createWorkflowSecretBindingRepository(ex, scope),
            }
          : {}),
      };
    },
  });
}

/** What main.ts gets: the app's dependencies, plus the scheduler it starts after listen. */
export type WiredApi = ApiDeps & {
  /** Present with RELAY_SCHEDULES on (REQ-233). */
  readonly scheduler?: Pick<ScheduleService, 'fireNext' | 'reconcile'>;
  /** Present with RELAY_FAILURE_ROUTING on (REQ-238); main.ts hands it to the change feed relay. */
  readonly failureRouter?: ReturnType<typeof createFailureRouter>;
  /** Present under production (REQ-232); main.ts starts it after listen. */
  readonly bulkProcessor?: BulkProcessor;
  /** RELAY_APPROVAL_POLICIES (REQ-287 part three): rejects gates past their policy's wait. */
  readonly approvalExpiry?: ApprovalExpirySweeper;
  /** RELAY_APPROVAL_POLICIES with RELAY_WEBHOOKS (REQ-488 part two): reminders and escalations. */
  readonly approvalReminders?: ApprovalReminderSweeper;
  /** RELAY_SUBWORKFLOWS (REQ-285 part two): starts, delivers and cancels child runs. */
  readonly childRuns?: ChildRunRouter;
  readonly spendAnomalies?: SpendAnomalySweeper;
  /** RELAY_AI_DRIFT (REQ-376 part two): the daily ai step drift sweep. */
  readonly aiDrift?: AiDriftSweeper;
  readonly insightDigests?: InsightDigestSweeper;
};

/**
 * Services, controllers and routes over one data source. main.ts and the in-process test
 * harness (D-018) both build the api through this, so tests run the production wiring.
 */
/** A connection check's whole budget: connect, send and read the status (REQ-460). */
const CONNECTION_CHECK_TIMEOUT_MS = 5_000;
// A check reads the status only; the body is drained up to this and dropped.
const CONNECTION_CHECK_MAX_BYTES = 65_536;
// A server's tool list carries every input schema, so it gets more room than a check's GET.
const MCP_CHECK_MAX_BYTES = 1_048_576;

/**
 * A connection check's GET (REQ-460, D-1274): through `dispatcher` (the SSRF guard), no
 * redirects, a 5 s budget, and the body read only to be dropped.
 */
export function createConnectionProbe(
  dispatcher: ExchangeOptions['dispatcher'],
  timeoutMs = CONNECTION_CHECK_TIMEOUT_MS,
): ConnectionProbe {
  return async ({ url, headers }) => {
    try {
      const res = await exchange(
        { method: 'GET', url, headers },
        {
          timeoutMs,
          maxResponseBytes: CONNECTION_CHECK_MAX_BYTES,
          signal: shutdownSignal,
          dispatcher,
        },
      );
      return { kind: 'response', status: res.status };
    } catch (err) {
      if (err instanceof UpstreamError) return { kind: 'failed', code: err.code };
      throw err;
    }
  };
}

/** A check's tools/list on an MCP server (REQ-470): the same guard and budget as the GET. */
export function createMcpToolsProbe(
  dispatcher: ExchangeOptions['dispatcher'],
  timeoutMs = CONNECTION_CHECK_TIMEOUT_MS,
): McpToolsProbe {
  return async (server) => {
    try {
      const tools = await listMcpTools(server, {
        timeoutMs,
        maxResponseBytes: MCP_CHECK_MAX_BYTES,
        signal: shutdownSignal,
        dispatcher,
      });
      return { kind: 'tools', names: tools.map((t) => t.name) };
    } catch (err) {
      if (!(err instanceof UpstreamError)) throw err;
      return err.code === 'upstream_http' && err.status !== undefined
        ? { kind: 'failed', error: `HTTP ${String(err.status)}`, status: err.status }
        : { kind: 'failed', error: err.code };
    }
  };
}

/**
 * What publish needs of each connection an agent's MCP tools name (REQ-470): its type and tool
 * allowlist now, or null when it's missing or disabled. Never its credentials.
 */
export function mcpConnectionViews(
  uow: UnitOfWork<{ connections: Pick<ConnectionRepository, 'current'> }>,
): (names: readonly string[]) => Promise<Record<string, McpConnectionView | null>> {
  return async (names) => {
    const res = await uow.transaction(async ({ connections }) => {
      const views: Record<string, McpConnectionView | null> = {};
      for (const name of names) {
        const c = await connections.current(name);
        views[name] =
          c === null || c.status === 'disabled'
            ? null
            : { type: c.type, tools: mcpToolNames(c.config['tools']) };
      }
      return { ok: true, views };
    });
    return res.views;
  };
}

/** A check's token call (REQ-466): the same guard and budget as the check's own GET. */
export function createConnectionTokenProbe(
  dispatcher: ExchangeOptions['dispatcher'],
  timeoutMs = CONNECTION_CHECK_TIMEOUT_MS,
): ConnectionTokenProbe {
  return async (config, clientSecret) => {
    try {
      const issued = await fetchClientCredentialsToken(config, clientSecret, {
        timeoutMs,
        signal: shutdownSignal,
        dispatcher,
      });
      return { kind: 'token', token: issued.accessToken };
    } catch (err) {
      if (!(err instanceof UpstreamError)) throw err;
      return {
        kind: 'failed',
        error:
          err.code === 'upstream_http' && err.status !== undefined
            ? `HTTP ${String(err.status)}`
            : err.code,
      };
    }
  };
}

function routeService(
  w: Wiring,
  gateway: GatewayAdmin,
  hooks: ReturnType<typeof apiHooks>,
): AiRouteService {
  return createAiRouteService({
    gateway,
    uow: (workspaceId) =>
      createUnitOfWork(w.db, (ex) => ({ audit: createAuditRepository(ex, { workspaceId }) }), {
        ...hooks,
        workspaceId,
      }),
    logger: w.logger,
  });
}

function runKeyService(
  w: Wiring,
  gateway: GatewayAdmin,
  cipher: SecretCipher,
  hooks: ReturnType<typeof apiHooks>,
): AiRunKeyService {
  return createAiRunKeyService({
    gateway,
    uow: (workspaceId) =>
      createUnitOfWork(
        w.db,
        (ex) => ({
          runKeys: createAiRunKeyRepository(ex, { workspaceId }),
          secrets: createSecretRepository(ex, { workspaceId }),
          audit: createAuditRepository(ex, { workspaceId }),
        }),
        { ...hooks, workspaceId },
      ),
    cipher,
    leaseSeconds: RUN_KEY_LEASE_SECONDS,
    newOwner: randomUUID,
    logger: w.logger,
  });
}

function connectionRoutesFor(
  w: Wiring,
  cipher: SecretCipher,
  hooks: ReturnType<typeof apiHooks>,
  mcp: boolean,
): RouteRegistrar {
  const uow = createUnitOfWork(
    w.db,
    (ex) => ({
      connections: createConnectionRepository(ex, currentScope()),
      secrets: createSecretRepository(ex, currentScope()),
      audit: createAuditRepository(ex, currentScope()),
      grants: createConnectionGrantRepository(ex),
    }),
    hooks,
  );
  const service = createConnectionService({
    uow,
    cipher,
    workspaceId: currentWorkspaceId,
    probe: w.connectionProbe ?? createConnectionProbe(createSsrfGuardedAgent({ allow: [] })),
    tokenProbe:
      w.connectionTokenProbe ?? createConnectionTokenProbe(createSsrfGuardedAgent({ allow: [] })),
    mcp,
    mcpProbe: w.mcpToolsProbe ?? createMcpToolsProbe(createSsrfGuardedAgent({ allow: [] })),
  });
  const consent = createConnectionConsentService({
    uow,
    cipher,
    workspaceId: currentWorkspaceId,
    publicUrl: w.publicUrl ?? null,
    exchange:
      w.connectionCodeExchange ??
      createConnectionCodeExchange(createSsrfGuardedAgent({ allow: [] })),
  });
  return connectionRoutes(
    createConnectionController(service),
    createConnectionConsentController(consent, service, w.publicUrl ?? null),
  );
}

/** The consent callback's code exchange, through the SSRF guard with the check's budget. */
export function createConnectionCodeExchange(
  dispatcher: ExchangeOptions['dispatcher'],
  timeoutMs = CONNECTION_CHECK_TIMEOUT_MS,
): CodeExchange {
  return async (config, clientSecret, grant) => {
    try {
      const issued = await exchangeAuthorizationCode(config, clientSecret, grant, {
        timeoutMs,
        signal: shutdownSignal,
        dispatcher,
      });
      return {
        kind: 'tokens',
        accessToken: issued.accessToken,
        expiresInSeconds: issued.expiresInSeconds,
        refreshToken: issued.refreshToken ?? null,
      };
    } catch (err) {
      if (!(err instanceof UpstreamError)) throw err;
      return {
        kind: 'failed',
        error:
          err.code === 'upstream_http' && err.status !== undefined
            ? `HTTP ${String(err.status)}`
            : err.code,
      };
    }
  };
}

/** The request's org plan grant and its operator-key booking (REQ-754 part two). */
function operatorKeyGateOf(w: Wiring, hooks: ReturnType<typeof apiHooks>): OperatorKeyGate {
  const uow = createUnitOfWork(
    w.db,
    (ex) => ({
      plans: createOrgPlanRepository(ex, currentScope()),
      usage: createOperatorUsageRepository(ex, currentScope()),
    }),
    hooks,
  );
  return {
    granted: async () =>
      (
        await uow.transaction(async ({ plans }) => ({
          ok: true,
          granted: await plans.operatorAiKey(),
        }))
      ).granted,
    book: async (usage) => {
      await uow.transaction(async ({ usage: books }) => {
        await books.book(usage);
        return { ok: true };
      });
    },
  };
}

function knowledgeBaseServiceOf(
  w: Wiring,
  hooks: ReturnType<typeof apiHooks>,
  /** Multi mode: what an upload's storage check reads (REQ-752 part four). */
  plan?: {
    readonly reposFor: (ex: Kysely<Database>) => StorageRepositories;
    readonly gate: StorageGate;
  },
) {
  if (w.embedder === undefined)
    throw new Error('RELAY_KNOWLEDGE_BASE is on but the api was wired without an embedder');
  return createKnowledgeBaseService({
    uow: createUnitOfWork(
      w.db,
      (ex) => ({
        knowledgeBases: createKnowledgeBaseRepository(ex, currentScope()),
        audit: createAuditRepository(ex, currentScope()),
        ...plan?.reposFor(ex),
      }),
      hooks,
    ),
    ...(plan === undefined ? {} : { planStorage: plan.gate }),
    embedder: w.embedder,
    ...(w.operatorKeySpend?.embeddings === true
      ? { operatorKey: operatorKeyGateOf(w, hooks) }
      : {}),
    onEmbedFailure: (err, base) => {
      w.logger.warn({ err, knowledge_base: base }, 'knowledge base embedding failed');
    },
  });
}

export function wireApi(w: Wiring): WiredApi {
  // REQ-746: only request transactions carry the hold cap. Background work (the bulk processor,
  // the scheduler, the child-run and failure routers, the approval and AI sweepers) gets bgHooks
  // and units of work of its own: a long tick there holds no caller, and a 503 would have no one
  // to retry it.
  const hooks = apiHooks(w.logger, w.holdCap);
  const bgHooks = apiHooks(w.logger);
  const uow = createUnitOfWork(w.db, (ex) => createRepositories(ex, currentScope()), hooks);
  const bgUow = createUnitOfWork(w.db, (ex) => createRepositories(ex, currentScope()), bgHooks);
  // Read through an owner's function, before any tenant is known (REQ-713).
  const tenantLookup = createTenantLookupRepository(w.db);
  const readiness = createReadinessService({
    state: w.state,
    ping: () => pingDatabase(w.db),
    timeoutMs: READY_PING_TIMEOUT_MS,
  });
  const flags = w.flags ?? gradedDefaults();
  const secretsOn = flagOn(flags.flags, 'RELAY_SECRETS');
  const connectionsOn = flagOn(flags.flags, 'RELAY_CONNECTIONS');
  const secretBindingsOn = secretBindingsEnabled(flags.profile, flags.flags);
  const idempotencyKeys = flagOn(flags.flags, 'RELAY_TRIGGER_IDEMPOTENCY');
  const usageOn = flagOn(flags.flags, 'RELAY_WORKFLOW_USAGE');
  // Plan limits hold in multi mode only; single mode's one org has the unlimited plan (REQ-752).
  const plansOn = tenancyMode() === 'multi';
  // Without the rollup the month's runs are counted live, never from stale counters (D-2183).
  const planCounters = flagOn(flags.flags, 'RELAY_USAGE_METERING');
  const planReposFor = (ex: Kysely<Database>) => ({
    plans: createOrgPlanRepository(ex, currentScope()),
    planUsage: createPlanUsageRepository(ex, { counters: planCounters }),
  });
  // One per process: uploads and sample saves read and add to the same org totals (D-2322).
  const storageGate: StorageGate = {
    log: w.logger,
    totals: createOrgStorageTotals({
      cache: createMemoryCache<OrgStorageTotal>(),
      remember: isStorageTimeout,
    }),
  };
  const priorityOn = flagOn(flags.flags, 'RELAY_PRIORITY');
  const concurrencyKeysOn = flagOn(flags.flags, 'RELAY_CONCURRENCY_KEYS');
  // The throttle runs only in the keyed claim, so it needs the concurrency flag too (REQ-266).
  const throttleKeysOn = concurrencyKeysOn && flagOn(flags.flags, 'RELAY_THROTTLE_KEYS');
  // Production only: the graded profile forces it off, and its routes are production routes.
  const intakeHoldOn = flags.profile === 'production' && flagOn(flags.flags, 'RELAY_INTAKE_HOLD');
  const mcpOn = connectionsOn && flagOn(flags.flags, 'RELAY_MCP_CLIENT');
  const publishFlags = {
    secrets: secretsOn,
    connections: connectionsOn,
    webhookDedupe: idempotencyKeys,
    workflowUsage: usageOn,
    schedules: flagOn(flags.flags, 'RELAY_SCHEDULES'),
    priority: priorityOn,
    concurrencyKeys: concurrencyKeysOn,
    throttleKeys: throttleKeysOn,
    failureRouting: flagOn(flags.flags, 'RELAY_FAILURE_ROUTING'),
    aiInputGuard: flagOn(flags.flags, 'RELAY_AI_INPUT_GUARD'),
    aiRoutes: flagOn(flags.flags, 'RELAY_PROVIDER_CONNECTIONS'),
    aiCache: flagOn(flags.flags, 'RELAY_AI_CACHE'),
    agentNode: flagOn(flags.flags, 'RELAY_AGENT_NODE'),
    // The config refuses RELAY_MCP_CLIENT without RELAY_CONNECTIONS (REQ-470). Publish derives its
    // own from the connection read below; this one lets the simulator accept such a definition.
    mcpTools: mcpOn,
  };
  const enforceLimits = flagOn(flags.flags, 'RELAY_ENFORCE_LIMITS');
  // The prompt registry (REQ-282): its routes and publish's reference check, production only.
  const promptsOn = flags.profile === 'production' && flagOn(flags.flags, 'RELAY_PROMPT_REGISTRY');
  // Production only, so the graded hook and logs stay exactly v1's (REQ-216).
  const securityEvents =
    flags.profile === 'production' ? createSecurityEvents(w.metrics) : undefined;
  const eventsDep = securityEvents === undefined ? {} : { events: securityEvents };
  // Badges for validate's send lint and the re-run and recovery previews (REQ-481, REQ-482, REQ-582).
  const declarations = connectionsOn
    ? connectionDeclarations(
        createUnitOfWork(
          w.db,
          (ex) => ({ connections: createConnectionRepository(ex, currentScope()) }),
          hooks,
        ),
      )
    : undefined;
  // Workflows kept in Git (REQ-504): production only; the guard reads a link only with it on.
  const gitWorkflows = flags.profile === 'production' && flagOn(flags.flags, 'RELAY_GIT_WORKFLOWS');
  const draftReview = flags.profile === 'production' && flagOn(flags.flags, 'RELAY_DRAFT_REVIEW');
  // Read on each publish, so turning the setting on applies without a restart (REQ-591).
  const publishRequiresReview = async () =>
    (await settings.runtime('publish_requires_review')).value === 1;
  const workflows = createWorkflowService({
    uow: plansOn
      ? createUnitOfWork(
          w.db,
          (ex) => ({ ...createRepositories(ex, currentScope()), ...planReposFor(ex) }),
          hooks,
        )
      : uow,
    ...(plansOn ? { planLimits: true } : {}),
    workspaceId: currentWorkspaceId,
    // Multi mode: the server picks ids and the client's id becomes the slug (REQ-705, D-2009).
    ...(tenancyMode() === 'multi' ? { newWorkflowId } : {}),
    guardsField: flags.profile === 'production',
    catalog: w.catalog,
    ...(w.extension?.nodeTypes.includes('code') === true
      ? { extension: w.extension, codeCheck: compileCodeStep }
      : {}),
    // The extension lists call_operation only with RELAY_OPENAPI_IMPORT on (REQ-494, D-1517).
    ...(w.extension?.nodeTypes.includes('call_operation') === true
      ? {
          operationReads: pinnedOperationReads(
            createUnitOfWork(
              w.db,
              (ex) => ({ integrations: createIntegrationRepository(ex, currentScope()) }),
              hooks,
            ),
            w.logger,
          ),
        }
      : {}),
    // The extension lists retrieve only with RELAY_KNOWLEDGE_BASE on (REQ-475, D-1665).
    ...(w.extension?.nodeTypes.includes('retrieve') === true
      ? {
          knowledgeBaseReads: knowledgeBaseReads(
            createUnitOfWork(
              w.db,
              (ex) => ({ knowledgeBases: createKnowledgeBaseRepository(ex, currentScope()) }),
              hooks,
            ),
            w.logger,
          ),
        }
      : {}),
    pageKey: toWorkflowPageKey,
    ...eventsDep,
    ...publishFlags,
    ...(mcpOn
      ? {
          mcpConnections: mcpConnectionViews(
            createUnitOfWork(
              w.db,
              (ex) => ({ connections: createConnectionRepository(ex, currentScope()) }),
              hooks,
            ),
          ),
        }
      : {}),
    liveEdit: flagOn(flags.flags, 'RELAY_LIVE_EDIT'),
    promptRegistry: promptsOn,
    // A failed read leaves every connection's support unknown, so the send lint can only warn
    // more, and validate's errors and warnings still come back (REQ-481).
    ...(declarations === undefined
      ? {}
      : {
          declarations: async () => {
            try {
              return await declarations();
            } catch (err) {
              w.logger.warn({ err }, 'connection declarations unreadable for validate lint');
              return new Map<string, IdempotencySupport>();
            }
          },
        }),
    gitWorkflows,
    ...(draftReview ? { requireReview: publishRequiresReview } : {}),
    enforceLimits,
    // New production workflows mask emails, phones and cards in AI prompts unless they say otherwise.
    ...(flags.profile === 'production' ? { defaultRedaction: DEFAULT_REDACTION } : {}),
    redaction: flags.profile === 'production',
    // Only production serves validate, so graded's start-up never derives the builder catalog.
    ...(flags.profile !== 'production' || w.catalogFiles === undefined
      ? {}
      : {
          outputFields: outputFieldsOf(
            deriveCatalog(w.catalogFiles.pack, w.catalogFiles.extension, CATALOG_UI),
          ),
        }),
  });
  const ratePolicy = w.rateLimits ?? DEFAULT_RATE_LIMITS;
  // Multi mode's org limits come from each org's plan (REQ-756); single mode reads no plan.
  const planUow = createUnitOfWork(
    w.db,
    (ex) => createOrgPlanRepository(ex, currentScope()),
    hooks,
  );
  const orgRates =
    flagOn(flags.flags, 'RELAY_RATE_LIMITS') && tenancyMode() === 'multi'
      ? createOrgRatePlans({
          read: async () =>
            (
              await planUow.transaction(async (plans) => ({
                ok: true,
                found: await plans.orgLimits(),
              }))
            ).found,
          workspaceId: currentWorkspaceId,
          defaultRequests: ratePolicy.limits.org,
          cache: createMemoryCache(),
          log: w.logger,
        })
      : null;
  const settings = createSettingsService({
    profile: flags.profile,
    workspaceId: currentWorkspaceId,
    windowSeconds: ratePolicy.windowSeconds,
    limits: {
      rateLimitsOn: flagOn(flags.flags, 'RELAY_RATE_LIMITS'),
      admissionOn: flagOn(flags.flags, 'RELAY_QUEUE_ADMISSION'),
      // Admission's own cap; with the flag off, config passes none, so show the env value it would use.
      maxReadyJobs: w.maxReadyJobs ?? w.settingsEnv?.maxReadyJobsOverride ?? DEFAULT_MAX_READY_JOBS,
      maxBodyBytes: BODY_LIMIT_BYTES,
      // Where the session and org buckets apply: the same reader the limiter uses (REQ-787).
      ...(orgRates === null
        ? {}
        : {
            requests: {
              session: ratePolicy.limits.session,
              // A failed plan read leaves `org` out rather than failing the whole list.
              org: () =>
                orgRates.current().catch((err: unknown) => {
                  w.logger.warn({ err }, 'org request limits unavailable for the limits list');
                  return null;
                }),
            },
          }),
    },
    env: w.settingsEnv ?? {
      overrides: w.rateLimits?.limits ?? {},
      profileFromEnv: false,
    },
    cache: createMemoryCache(),
    ...(draftReview
      ? {}
      : {
          inactive: {
            publish_requires_review:
              'publish_requires_review needs RELAY_DRAFT_REVIEW on this api; without it no one can ask for a review',
          },
        }),
    uow: createUnitOfWork(
      w.db,
      (ex) => ({
        settings: createSettingsRepository(ex, currentScope()),
        audit: createAuditRepository(ex, currentScope()),
        auditRead: createAuditReadRepository(ex, currentScope()),
        sessions: {
          deleteExpiredForPolicy: (orgId, idle, absolute) =>
            deleteExpiredSessionsForPolicy(ex, orgId, idle, absolute),
        },
      }),
      hooks,
    ),
  });
  // Production only, like the events: graded hooks and keys are unlimited, as in v1 (REQ-260).
  const rateLimiter = flagOn(flags.flags, 'RELAY_RATE_LIMITS')
    ? createRateLimiter({
        repo: rateLimitBucketsFor(w),
        policy: ratePolicy,
        // The session limit (REQ-787) is the operator's alone, the org's is its plan's (REQ-756);
        // the others are runtime settings, a key's defaulting to its plan's in multi mode.
        limitFor: async (scope) => {
          if (scope === 'session') return ratePolicy.limits.session;
          if (scope === 'org') {
            return (await orgRates?.current())?.requests ?? ratePolicy.limits.org;
          }
          const setting = await settings.runtime(scope);
          if (scope !== 'api_key' || orgRates === null) return setting.value;
          return apiKeyLimit(setting, await orgRates.current());
        },
        ...(w.metrics === undefined ? {} : { onLimited: (scope) => w.metrics?.rateLimited(scope) }),
        log: w.logger,
      })
    : undefined;
  // With the store on, a trigger also pins secret versions (REQ-223), through the scoped secrets
  // repository in the same transaction as the run insert.
  // Connections (REQ-460) pin the same way, through their own scoped repository.
  const billingOn = w.billing !== undefined;
  // Multi mode only (REQ-780): a suspended org's new runs are refused at admission.
  const suspensionOn = tenancyMode() === 'multi';
  const triggerUowFor = (h: ReturnType<typeof apiHooks>, plain: typeof uow) =>
    secretsOn || connectionsOn || billingOn || suspensionOn || plansOn
      ? createUnitOfWork(
          w.db,
          (ex) => ({
            ...createRepositories(ex, currentScope()),
            ...(secretsOn ? { secrets: createSecretRepository(ex, currentScope()) } : {}),
            ...(connectionsOn
              ? { connections: createConnectionRepository(ex, currentScope()) }
              : {}),
            ...(secretBindingsOn
              ? {
                  apiKeys: createApiKeyRepository(ex, currentScope()),
                  secretBindings: createWorkflowSecretBindingRepository(ex, currentScope()),
                }
              : {}),
            ...(billingOn ? { billingHolds: createBillingHoldRepository(ex, currentScope()) } : {}),
            ...(suspensionOn
              ? { orgSuspensions: createOrgSuspensionRepository(ex, currentScope()) }
              : {}),
            ...(plansOn ? planReposFor(ex) : {}),
          }),
          h,
        )
      : plain;
  const triggerUow = triggerUowFor(hooks, uow);
  const bgTriggerUow = triggerUowFor(bgHooks, bgUow);
  const admissionOn = flagOn(flags.flags, 'RELAY_QUEUE_ADMISSION');
  const maxHeldRuns = w.maxHeldRuns ?? DEFAULT_MAX_HELD_RUNS;
  const triggerServiceFor = (u: typeof triggerUow) =>
    createTriggerService({
      uow: u,
      secrets: secretsOn,
      connections: connectionsOn,
      ...(secretBindingsOn ? { secretBindings: true } : {}),
      ...(priorityOn ? { priorityOffsetMs: w.priorityOffsetMs ?? DEFAULT_PRIORITY_OFFSET_MS } : {}),
      ...(concurrencyKeysOn ? { concurrencyKeys: true } : {}),
      ...(throttleKeysOn ? { throttleKeys: true } : {}),
      ...(w.secretCipher === undefined
        ? {}
        : { cipher: w.secretCipher, workspaceId: currentWorkspaceId }),
      ...(usageOn ? { inputCheck: createInputChecker() } : {}),
      ...(rateLimiter === undefined
        ? {}
        : { admitWebhook: (id: string) => rateLimiter.check('hook_workflow', id) }),
      ...(admissionOn
        ? {
            admission: {
              maxReadyJobs: w.maxReadyJobs ?? DEFAULT_MAX_READY_JOBS,
              retryAfterSeconds: QUEUE_FULL_RETRY_AFTER_SECONDS,
              ...(w.metrics === undefined
                ? {}
                : {
                    onRefused: (t: TriggerType) => {
                      w.metrics?.queueFull(t === 'webhook' ? 'webhook' : 'manual');
                    },
                  }),
            },
          }
        : {}),
      ...(intakeHoldOn
        ? { intakeHold: { maxHeldRuns, retryAfterSeconds: HELD_FULL_RETRY_AFTER_SECONDS } }
        : {}),
      ...(billingOn ? { billingHold: { graceDays: BILLING_GRACE_DAYS } } : {}),
      ...(suspensionOn ? { orgSuspension: true } : {}),
      ...(plansOn
        ? { planLimits: true, orgQueue: { retryAfterSeconds: QUEUE_FULL_RETRY_AFTER_SECONDS } }
        : {}),
    });
  const triggerService = triggerServiceFor(triggerUow);
  // Support access (REQ-781): multi mode only. The operator's reads run as each workspace of the
  // org, under the same row-level security as its own members' requests.
  const supportAccess = suspensionOn
    ? createSupportAccessController(
        createSupportAccessService({
          uow: createUnitOfWork(
            w.db,
            (ex) => ({
              grants: createSupportGrantRepository(ex, currentScope()),
              settings: createSettingsRepository(ex, currentScope()),
              audit: createAuditRepository(ex, currentScope()),
            }),
            hooks,
          ),
          readUow: createUnitOfWork(
            w.db,
            (ex) => ({
              grants: createSupportGrantRepository(ex, currentScope()),
              audit: createAuditRepository(ex, currentScope()),
              workflows: createWorkflowRepository(ex, currentScope()),
              runs: createRunRepository(ex, currentScope()),
              steps: createStepRepository(ex),
            }),
            hooks,
          ),
          lookup: createSupportAccessLookup(w.db),
        }),
      )
    : undefined;
  const bgTriggerService = triggerServiceFor(bgTriggerUow);
  const triggers = createTriggerController(triggerService, { idempotencyKeys });
  // Sub-workflows (REQ-285): the child-run router starts each parked call_workflow step's child
  // through the trigger path, delivers its end, and cancels children nobody waits for.
  const childRuns = flagOn(flags.flags, 'RELAY_SUBWORKFLOWS')
    ? createChildRunRouter({
        uow: bgTriggerUow,
        triggers: bgTriggerService,
        cancel: createCancelService({ uow: bgUow, ...metricsDep(w.metrics) }),
        everyMs: w.childRunPollMs ?? CHILD_RUN_POLL_MS,
        batch: 100,
        log: w.logger,
      })
    : undefined;
  // Schedules (REQ-233): production only, behind RELAY_SCHEDULES. Fires go through the same
  // trigger path, in a transaction that also holds the schedule row.
  const schedulesOn = flagOn(flags.flags, 'RELAY_SCHEDULES');
  // The routes' service carries the cap; the scheduler main.ts polls with gets one without it.
  const scheduleServiceFor = (u: typeof triggerUow, t: TriggerService) =>
    createScheduleService({
      uow: u,
      triggers: t,
      ...(w.metrics === undefined
        ? {}
        : { onFire: (outcome: string) => w.metrics?.scheduleFire(outcome) }),
    });
  const schedules = schedulesOn ? scheduleServiceFor(triggerUow, triggerService) : undefined;
  const scheduler = schedulesOn ? scheduleServiceFor(bgTriggerUow, bgTriggerService) : undefined;
  // Failure routing (REQ-238): a change feed consumer that starts handlers through the trigger
  // path, in the relay's cursor transaction.
  const failureRouter = flagOn(flags.flags, 'RELAY_FAILURE_ROUTING')
    ? createFailureRouter({
        triggers: bgTriggerService,
        log: w.logger,
        ...(w.metrics === undefined
          ? {}
          : {
              onRoute: (outcome: FailureRouteOutcome) => {
                w.metrics?.failureRoute(outcome);
              },
            }),
      })
    : undefined;
  const ops = createOpsController(readiness, flags);
  const apiKeyEnv = w.apiKeyEnv ?? 'test';
  // Key management exists only with keys on, so the graded route set stays the v1 one.
  const keyRoutes = flagOn(flags.flags, 'RELAY_API_KEYS')
    ? [
        apiKeyRoutes(
          createApiKeyController(
            createApiKeyService({
              uow: createUnitOfWork(
                w.db,
                (ex) => ({
                  apiKeys: createApiKeyRepository(ex, currentScope()),
                  audit: createAuditRepository(ex, currentScope()),
                }),
                hooks,
              ),
              env: apiKeyEnv,
              ...(secretBindingsOn ? { secretBindings: true } : {}),
            }),
          ),
        ),
      ]
    : [];
  // The gateway's request log (REQ-419) exists only with its flag on, and then it needs the client.
  if (flagOn(flags.flags, 'RELAY_AI_GATEWAY') && w.aiGateway === undefined) {
    throw new Error(
      'RELAY_AI_GATEWAY is on but the api was wired without the gateway admin client',
    );
  }
  const aiRoutes =
    flagOn(flags.flags, 'RELAY_AI_GATEWAY') && w.aiGateway !== undefined
      ? [
          ...(flagOn(flags.flags, 'RELAY_PROVIDER_CONNECTIONS')
            ? [
                providerConnectionRoutes(
                  w.aiGateway,
                  w.providerConnectionAudit ??
                    createProviderConnectionAudit({
                      uow: createUnitOfWork(
                        w.db,
                        (ex) => ({ audit: createAuditRepository(ex, currentScope()) }),
                        hooks,
                      ),
                      logger: w.logger,
                    }),
                ),
                providerKeyRoutes(
                  createProviderKeyController(
                    createProviderKeyService({
                      gateway: w.aiGateway,
                      uow: createUnitOfWork(
                        w.db,
                        (ex) => ({ audit: createAuditRepository(ex, currentScope()) }),
                        hooks,
                      ),
                      logger: w.logger,
                    }),
                  ),
                ),
                // Keys for apps outside Relay (REQ-423): their own flag, on top of connections.
                ...(flagOn(flags.flags, 'RELAY_GATEWAY_KEYS')
                  ? [
                      gatewayKeyRoutes(
                        createGatewayKeyController(
                          createGatewayKeyService({
                            gateway: w.aiGateway,
                            uow: (workspaceId) =>
                              createUnitOfWork(
                                w.db,
                                (ex) => ({ audit: createAuditRepository(ex, { workspaceId }) }),
                                { ...hooks, workspaceId },
                              ),
                            logger: w.logger,
                          }),
                        ),
                      ),
                    ]
                  : []),
                // The run key is sealed under the workspace key, so it needs the secrets store.
                ...(w.secretCipher === undefined || !flagOn(flags.flags, 'RELAY_SECRETS')
                  ? []
                  : [
                      aiRunKeyRoutes(
                        createAiRunKeyController(
                          runKeyService(w, w.aiGateway, w.secretCipher, hooks),
                        ),
                      ),
                    ]),
                ...(() => {
                  // Route changes are gated on eval runs only where eval suites exist (REQ-501).
                  const routes = routeService(w, w.aiGateway, hooks);
                  if (!flagOn(flags.flags, 'RELAY_EVAL_SUITES')) {
                    return [aiRouteRoutes(createAiRouteController(routes))];
                  }
                  const gates = createAiRouteGateService({
                    routes,
                    uow: (workspaceId) =>
                      createUnitOfWork(
                        w.db,
                        (ex) => ({
                          settings: createSettingsRepository(ex, { workspaceId }),
                          evalSuites: createEvalSuiteRepository(ex, { workspaceId }),
                          evalRuns: createEvalRunRepository(ex, { workspaceId }),
                          audit: createAuditRepository(ex, { workspaceId }),
                        }),
                        { ...hooks, workspaceId },
                      ),
                  });
                  return [
                    aiRouteRoutes(createAiRouteController(routes, gates), { gated: true }),
                    aiRouteGateRoutes(createAiRouteGateController(gates)),
                  ];
                })(),
                aiDefaultRouteRoutes(
                  createAiDefaultRouteController(
                    createAiDefaultRouteService({
                      routes: routeService(w, w.aiGateway, hooks),
                      uow: (workspaceId) =>
                        createUnitOfWork(
                          w.db,
                          (ex) => ({
                            settings: createSettingsRepository(ex, { workspaceId }),
                            audit: createAuditRepository(ex, { workspaceId }),
                          }),
                          { ...hooks, workspaceId },
                        ),
                    }),
                  ),
                ),
              ]
            : []),
          aiRequestRoutes(
            createAiRequestController(
              createAiRequestService({ gateway: w.aiGateway, logger: w.logger }),
              createAiCaptureService({
                gateway: w.aiGateway,
                uow: createUnitOfWork(
                  w.db,
                  (ex) => ({ audit: createAuditRepository(ex, currentScope()) }),
                  hooks,
                ),
                logger: w.logger,
              }),
            ),
            DEFAULT_SCOPE.workspaceId,
          ),
        ]
      : [];
  // The secrets store (REQ-223) exists only with its flag on, and then it needs the KEKs.
  if (flagOn(flags.flags, 'RELAY_SECRETS') && w.secretCipher === undefined) {
    throw new Error('RELAY_SECRETS is on but the api was wired without a secret cipher');
  }
  const secretsRoutes =
    flagOn(flags.flags, 'RELAY_SECRETS') && w.secretCipher !== undefined
      ? [
          secretRoutes(
            createSecretController(
              createSecretService({
                uow: createUnitOfWork(
                  w.db,
                  (ex) => ({
                    secrets: createSecretRepository(ex, currentScope()),
                    audit: createAuditRepository(ex, currentScope()),
                  }),
                  hooks,
                ),
                cipher: w.secretCipher,
                workspaceId: currentWorkspaceId,
              }),
            ),
          ),
        ]
      : [];
  // Connections (REQ-460) seal under the secrets store's workspace key; config refuses the flag
  // without RELAY_SECRETS, so the cipher is there whenever this is on.
  if (flagOn(flags.flags, 'RELAY_CONNECTIONS') && w.secretCipher === undefined) {
    throw new Error('RELAY_CONNECTIONS is on but the api was wired without a secret cipher');
  }
  const connectionsRoutes =
    flagOn(flags.flags, 'RELAY_CONNECTIONS') && w.secretCipher !== undefined
      ? [connectionRoutesFor(w, w.secretCipher, hooks, flagOn(flags.flags, 'RELAY_MCP_CLIENT'))]
      : [];
  // Integrations imported from OpenAPI specs (REQ-493 part two).
  const integrationsRoutes = flagOn(flags.flags, 'RELAY_OPENAPI_IMPORT')
    ? [
        integrationRoutes(
          createIntegrationController(
            createIntegrationService({
              uow: createUnitOfWork(
                w.db,
                (ex) => ({
                  integrations: createIntegrationRepository(ex, currentScope()),
                  audit: createAuditRepository(ex, currentScope()),
                }),
                hooks,
              ),
              fetcher: w.specFetcher ?? createSpecFetcher(createSsrfGuardedAgent({ allow: [] })),
              importer:
                w.specImporter ??
                createSpecImporter(IMPORT_WORKER_LIMITS, (err) => {
                  w.logger.error({ err }, 'openapi import worker failed');
                }),
            }),
          ),
        ),
      ]
    : [];
  // buildApi uses the key store only when RELAY_API_KEYS is on. Its two calls run before the
  // workspace is known, through the owner's functions (D-287), so they need no transaction.
  const keyStore = createApiKeyRepository(w.db, DEFAULT_SCOPE);
  const apiKeys = createApiKeyAuth({
    keys: {
      // The lookup runs outside a unit of work, so the database failure is mapped here: a lost
      // database answers 503 database_unavailable, not 500 (SAD 9g).
      findUsable: async (hash) => {
        try {
          return await keyStore.findUsable(hash);
        } catch (err) {
          if (isDatabaseFailure(err)) {
            throw new DatabaseFailureError('api key lookup failed', { cause: err });
          }
          throw err;
        }
      },
      touch: (id, secs) => keyStore.touch(id, secs),
    },
    env: apiKeyEnv,
    servedWorkspaceId: DEFAULT_SCOPE.workspaceId,
    logger: w.logger,
  });
  // Sign-in (REQ-211): users and sessions carry no workspace_id, so these reads need no
  // workspace RLS; the unit of work still sets it, like every api transaction.
  const localOn = flagOn(flags.flags, 'RELAY_LOCAL_LOGIN');
  const oidcOn = flagOn(flags.flags, 'RELAY_OIDC_LOGIN');
  if (oidcOn && w.oidc === undefined) {
    throw new Error('RELAY_OIDC_LOGIN is on but the api was wired without an OIDC provider');
  }
  const samlOn = flagOn(flags.flags, 'RELAY_SAML_LOGIN');
  if (samlOn && w.saml === undefined) {
    throw new Error('RELAY_SAML_LOGIN is on but the api was wired without SAML settings');
  }
  const lifetimes = w.sessionLifetimes ?? DEFAULT_SESSION_LIFETIMES;
  const production = flags.profile === 'production';
  // A failed connections read leaves every badge unknown, so a risk score can only go up (REQ-601).
  const riskDeclarations =
    declarations === undefined
      ? undefined
      : async () => {
          try {
            return await declarations();
          } catch (err) {
            w.logger.warn({ err }, 'connection declarations unreadable for risk scores');
            return new Map<string, IdempotencySupport>();
          }
        };
  const requireTotpForAdmins = async () =>
    (await settings.runtime('require_totp_for_admins')).value === 1;
  // The security page (REQ-600, D-1575): read-only, its own transaction per call.
  const securityPosture = createSecurityPostureService({
    uow: createUnitOfWork(
      w.db,
      (ex) => ({
        workflows: createWorkflowRepository(ex, currentScope()),
        apiKeys: createApiKeyRepository(ex, currentScope()),
        secrets: createSecretRepository(ex, currentScope()),
        members: createMembersRepository(ex, currentScope()),
        auditRead: createAuditReadRepository(ex, currentScope()),
        acceptances: createSecurityAcceptanceRepository(ex, currentScope()),
        ...(flagOn(flags.flags, 'RELAY_AI_BUDGETS')
          ? { budgets: createAiBudgetRepository(ex, currentScope()) }
          : {}),
      }),
      hooks,
    ),
    catalog: w.catalog,
    ...(riskDeclarations === undefined ? {} : { declarations: riskDeclarations }),
    // With the off switch off, config refuses to start without the token.
    demoTokenAccepted: !flagOn(flags.flags, 'RELAY_DEMO_TOKEN_DISABLED'),
    apiKeys: flagOn(flags.flags, 'RELAY_API_KEYS'),
    secrets: flagOn(flags.flags, 'RELAY_SECRETS'),
    aiInputGuard: flagOn(flags.flags, 'RELAY_AI_INPUT_GUARD'),
    ssoMfaUnchecked:
      (flagOn(flags.flags, 'RELAY_OIDC_LOGIN') && w.oidcRequireMfa === false) ||
      (flagOn(flags.flags, 'RELAY_SAML_LOGIN') && w.saml?.mfa === 'idp'),
    totpRequired: requireTotpForAdmins,
  });
  const lifetimesFor = settings.sessionLimits;
  const sessionPolicy = production ? { lifetimesFor } : {};
  const loginUow = createUnitOfWork(
    w.db,
    (ex) => ({
      users: createUserRepository(ex),
      access: createAccessRepository(ex, { workspaceId: tenantOrDefault().workspaceId }),
      sessions: createSessionRepository(ex),
      throttle: createLoginThrottleRepository(ex),
      audit: createAuditRepository(ex),
      orgSso: createOrgSsoSignInRepository(ex),
    }),
    // Login runs before any tenant is known; it acts in the install's default workspace (D-2007).
    { ...hooks, workspaceId: () => tenantOrDefault().workspaceId },
  );
  // The account page (REQ-725, REQ-726). Like login it acts before any workspace is chosen.
  const totpUow = createUnitOfWork(
    w.db,
    (ex) => ({
      totp: createTotpRepository(ex),
      account: createAccountRepository(ex),
      users: createUserRepository(ex),
      sessions: createSessionRepository(ex),
      throttle: createLoginThrottleRepository(ex),
      audit: createAuditRepository(ex),
      terms: createTermsAcceptanceRepository(ex),
    }),
    { ...hooks, workspaceId: () => tenantOrDefault().workspaceId },
  );
  const sessionStore = createSessionRepository(w.db);
  // Org reads run outside a unit of work (owner's functions, no workspace), so an outage is
  // mapped here as the session lookup's is: a 503, not a bare 500.
  const orgStore = guardDatabase(createOrgRepository(w.db), 'org lookup failed');
  const sessions = createSessionAuth({
    lastTouch: createMemoryCache({ clearAtCapacity: 10_000 }),
    sessions: {
      findActive: async (hash, idle, absolute) => {
        try {
          return await sessionStore.findActive(hash, idle, absolute);
        } catch (err) {
          if (isDatabaseFailure(err)) {
            throw new DatabaseFailureError('session lookup failed', { cause: err });
          }
          throw err;
        }
      },
      touch: (id, secs) => sessionStore.touch(id, secs),
    },
    idleSeconds: lifetimes.idleSeconds,
    ...(tenancyMode() === 'multi'
      ? {
          rememberWorkspace: {
            store: (userId: string, workspaceId: string) =>
              orgStore.touchWorkspace(userId, workspaceId),
            last: createMemoryCache<string>({ clearAtCapacity: 10_000 }),
          },
        }
      : {}),
    ...sessionPolicy,
    ...(production
      ? {
          async requiresTotpEnrolment(userId, role) {
            // Multi mode: a local account that shares an org sets TOTP up before it acts in a
            // workspace (D-V3-6); the account page, outside this check, is where it does so.
            if (tenancyMode() === 'multi') {
              const { must } = await totpUow.transaction(async ({ totp }) => ({
                ok: true,
                must: await totp.mustEnrol(userId),
              }));
              if (must) return 'shared_org' as const;
            }
            if (
              !roleAllows(role, 'settings:manage') ||
              !(await runAsTenant(tenantOrDefault(), requireTotpForAdmins))
            ) {
              return false;
            }
            const { enrolled } = await loginUow.transaction(async ({ users }) => ({
              ok: true,
              enrolled: await users.hasTotp(userId),
            }));
            return !enrolled;
          },
        }
      : {}),
    logger: w.logger,
  });
  // Roles and grants for every signed-in request (REQ-213), read in the served workspace.
  const access = createAccessService({
    uow: createUnitOfWork(
      w.db,
      (ex) => ({ access: createAccessRepository(ex, currentScope()) }),
      hooks,
    ),
    workspaceId: currentWorkspaceId,
  });
  // Refusal rows land after their answer (D-303); app.close waits for them before main closes
  // the pool.
  const refusals = createInFlight();
  // Login reads the session limits before any tenant is known: the install's default workspace
  // in multi mode, the request's own otherwise (D-2007).
  const loginPolicy = production
    ? { lifetimesFor: () => runAsTenant(tenantOrDefault(), lifetimesFor) }
    : {};
  // An org that enforces its own provider turns away the password and install-wide sign-in
  // for its verified domains (REQ-736 part three). Only where the org's sign-in is wired too
  // (multi mode, the flag, sealed secrets, a public URL), or enforcing would lock people out.
  const orgSsoSignInOn =
    production &&
    flagOn(flags.flags, 'RELAY_ORG_SSO') &&
    w.totpSealer !== undefined &&
    w.publicUrl !== undefined &&
    w.publicUrl !== null;
  const orgSsoEnforcement = (): boolean => orgSsoSignInOn && tenancyMode() === 'multi';
  const enforcementLookup = guardDatabase(
    createOrgSsoSignInRepository(w.db),
    'org SSO enforcement lookup failed',
  );
  const ssoEnforcement = orgSsoSignInOn
    ? {
        ssoRequired: async (email: string) =>
          orgSsoEnforcement() && (await enforcementLookup.enforcedOrgFor(email)) !== null,
      }
    : {};
  const breakGlassLookup = orgSsoSignInOn
    ? {
        breakGlass: (userId: string, email: string) => enforcementLookup.breakGlass(userId, email),
      }
    : {};
  const loginService = createLoginService({
    uow: loginUow,
    ...ssoEnforcement,
    ...breakGlassLookup,
    hasher: w.passwords ?? createArgon2Hasher(),
    lifetimes,
    ...loginPolicy,
    throttlePolicy: w.loginThrottle ?? DEFAULT_LOGIN_THROTTLE,
    log: w.logger,
    inFlight: refusals,
    totp: createTotpVault(w.totpSealer ?? null),
    // Multi mode lets TOTP wait until an org needs it (D-V3-6); single mode keeps it required.
    totpOptional: tenancyMode() === 'multi',
    requireVerifiedEmail: tenancyMode() === 'multi',
    ...(w.demoAccountEmail === undefined || w.demoAccountEmail === null
      ? {}
      : {
          demoAccount: {
            email: w.demoAccountEmail,
            // Editor at most: the password-only path must never reach admin or owner powers.
            // Multi mode signs in before any workspace is named, so it asks across all (D-2196).
            mayUsePasswordOnly: async (userId: string) => {
              if (tenancyMode() === 'multi') {
                // A platform operator never signs in on the shared password (REQ-780).
                if ((w.operatorUserIds ?? []).includes(userId)) return false;
                return tenantLookup.passwordOnlyAllowed(userId);
              }
              const role = (await access.accessOf(userId))?.role;
              return role === 'editor' || role === 'approver' || role === 'viewer';
            },
          },
        }),
  });
  const federatedLogin = (method: 'oidc' | 'saml', provider: OidcProvider) =>
    createOidcLoginService({
      provider,
      method,
      requireMfa: method === 'saml' || (w.oidcRequireMfa ?? true),
      ...(method === 'oidc' && w.oidcPolicy?.hostedDomain !== undefined
        ? { hostedDomain: w.oidcPolicy.hostedDomain }
        : {}),
      ...(method === 'oidc' && w.oidcPolicy?.groupRoles !== undefined
        ? { groupRoles: w.oidcPolicy.groupRoles }
        : {}),
      uow: loginUow,
      lifetimes,
      ...sessionPolicy,
      requireTotpForAdmins,
      orgSsoEnforcement,
      log: w.logger,
      inFlight: refusals,
    });
  // SAML (REQ-737): the same sign-in service behind a SAML adapter, its replays refused through
  // the database so every instance sees them.
  const saml =
    samlOn && w.saml !== undefined
      ? createSamlProvider(
          w.saml,
          guardDatabase(createSamlReplayRepository(w.db), 'SAML replay check failed'),
        )
      : null;
  const loginRoutes =
    localOn || oidcOn || samlOn
      ? [
          authRoutes(
            createAuthController(
              loginService,
              {
                local: localOn,
                oidc: oidcOn,
                ...(samlOn ? { saml: true } : {}),
                ...(w.demoAccountEmail === undefined || w.demoAccountEmail === null
                  ? {}
                  : { demo_account: { email: w.demoAccountEmail } }),
              },
              {
                ...eventsDep,
                log: w.logger,
                roleOf: async (userId) => (await access.accessOf(userId))?.role ?? null,
              },
            ),
            {
              ...eventsDep,
              validateSessionPolicy:
                w.validateSessionPolicy ??
                // At boot there's no request: check tenant one; every workspace's own limits are
                // validated when they are written (REQ-436).
                (() =>
                  runAsTenant(DEFAULT_TENANT, async () => {
                    const { idleSeconds, absoluteSeconds } = await lifetimesFor();
                    validateSessionLimits(idleSeconds, absoluteSeconds);
                  })),
              onClose: () => refusals.drain(),
              local: localOn,
              oidc:
                oidcOn && w.oidc !== undefined
                  ? createOidcController(federatedLogin('oidc', w.oidc), undefined, loginService)
                  : null,
            },
          ),
          ...(saml === null
            ? []
            : [
                samlRoutes(
                  createOidcController(
                    federatedLogin('saml', saml),
                    undefined,
                    loginService,
                    SAML_FLOW_COOKIES,
                  ),
                  () => saml.metadata(),
                ),
              ]),
        ]
      : [];
  // The account page's own routes (REQ-725, REQ-726): production only, with local login, either mode.
  // Lapsed TOTP set-ups go within ten minutes of their hour's grace.
  const TOTP_SWEEP_MS = 10 * 60_000;
  const totpEnrolment = createTotpEnrolmentService({
    uow: totpUow,
    vault: createTotpVault(w.totpSealer ?? null),
    hasher: w.passwords ?? createArgon2Hasher(),
    tenancy: tenancyMode(),
    log: w.logger,
  });
  // Org invites (REQ-732): multi mode with a public URL to build the emailed link from.
  const orgInvites =
    production && tenancyMode() === 'multi' && (w.publicUrl ?? null) !== null
      ? createOrgInviteService({
          orgs: orgStore,
          uow: createUnitOfWork(
            w.db,
            (ex) => ({
              invites: createOrgInviteRepository(ex),
              tokens: createAccountTokenRepository(ex),
              outbox: createEmailOutboxRepository(ex),
            }),
            { ...hooks, workspaceId: () => tenantOrDefault().workspaceId },
          ),
          publicUrl: w.publicUrl ?? '',
          // Invite and accept act in one of the org's workspaces, so its plan can be read
          // (REQ-752's members gate, D-2185).
          acceptUow: (workspaceId: string) =>
            createUnitOfWork(
              w.db,
              (ex) => ({
                invites: createOrgInviteRepository(ex),
                tokens: createAccountTokenRepository(ex),
                outbox: createEmailOutboxRepository(ex),
                plans: createOrgPlanRepository(ex, { workspaceId }),
                planUsage: createPlanUsageRepository(ex, { counters: planCounters }),
              }),
              { ...hooks, workspaceId },
            ),
          ...(plansOn ? { planLimits: { log: w.logger } } : {}),
        })
      : undefined;
  // Google and GitHub sign-in (REQ-722): production, multi mode, each provider set up in env.
  const providerSignIn =
    production && tenancyMode() === 'multi' && (w.signInProviders?.length ?? 0) > 0
      ? createProviderSignInService({
          clients: w.signInProviders ?? [],
          uow: totpUow,
          lifetimesFor: () => runAsTenant(tenantOrDefault(), lifetimesFor),
          // Sign-up with a provider (REQ-720, D-2202): the REQ-724 limits without the captcha.
          signup: {
            open: (w.signup?.mode ?? 'open') === 'open',
            termsVersion: w.termsVersion ?? DEFAULT_TERMS_VERSION,
            newTenantId,
            guard: createSignupGuard({
              buckets: rateLimitBucketsFor(w),
              disposableDomains: loadDisposableDomains(),
            }),
          },
          ...ssoEnforcement,
          ...(orgInvites === undefined
            ? {}
            : { invitedAddress: (token: string) => orgInvites.invitedAddress(token) }),
        })
      : undefined;
  const providerRouteList = production
    ? [
        providerSignIn === undefined
          ? providerRoutes(null, [])
          : providerRoutes(
              createProviderController({ service: providerSignIn, sessions: loginService }),
              providerSignIn.providers,
            ),
      ]
    : [];
  // Export my data (REQ-726 part three, D-2407); lapsed files go with the TOTP sweep.
  const accountExports = createAccountExportService({
    uow: createUnitOfWork(
      w.db,
      (ex) => ({
        exports: createAccountExportRepository(ex),
        account: createAccountRepository(ex),
        outbox: createEmailOutboxRepository(ex),
        audit: createAuditRepository(ex),
      }),
      { ...hooks, workspaceId: () => tenantOrDefault().workspaceId },
    ),
    // The ready notice goes where account email does: multi mode with a public URL.
    mail:
      tenancyMode() === 'multi' && (w.publicUrl ?? null) !== null
        ? { publicUrl: w.publicUrl ?? '', product: 'Relay' }
        : null,
  });
  const accountRouteList =
    production && (localOn || providerSignIn !== undefined)
      ? [
          accountRoutes(
            createAccountController({
              sessions: loginService,
              totp: totpEnrolment,
              account: createAccountService({
                uow: totpUow,
                hasher: w.passwords ?? createArgon2Hasher(),
                tenancy: tenancyMode(),
                ...(w.oidcPolicy?.issuer === undefined
                  ? {}
                  : { installIssuer: w.oidcPolicy.issuer }),
              }),
              ...(providerSignIn === undefined ? {} : { providers: providerSignIn }),
              exports: accountExports,
            }),
            {
              ...eventsDep,
              sweep: {
                run: () =>
                  runAccountSweeps([() => totpEnrolment.sweep(), () => accountExports.purge()]),
                everyMs: TOTP_SWEEP_MS,
                log: w.logger,
              },
            },
          ),
        ]
      : [];
  // Emailed reset and verify links (REQ-721, REQ-723): production, multi mode, with a public URL
  // to build the links from. The worker's outbox drain sends them (REQ-728).
  const accountEmail =
    production && tenancyMode() === 'multi' && (w.publicUrl ?? null) !== null
      ? createAccountEmailService({
          uow: createUnitOfWork(
            w.db,
            (ex) => ({
              tokens: createAccountTokenRepository(ex),
              outbox: createEmailOutboxRepository(ex),
              users: createUserRepository(ex),
              account: createAccountRepository(ex),
              audit: createAuditRepository(ex),
              ...(orgSsoEnforcement() ? { orgSso: createOrgSsoSignInRepository(ex) } : {}),
            }),
            { ...hooks, workspaceId: () => tenantOrDefault().workspaceId },
          ),
          hasher: w.passwords ?? createArgon2Hasher(),
          publicUrl: w.publicUrl ?? '',
          ...ssoEnforcement,
        })
      : null;
  // Public sign-up (REQ-720, REQ-724, D-2200): with the emailed links and local passwords on.
  const signupCaptcha = w.signup?.captcha ?? null;
  const signupService =
    accountEmail !== null && localOn && w.publicUrl !== undefined && w.publicUrl !== null
      ? createSignupService({
          newTenantId,
          uow: createUnitOfWork(
            w.db,
            (ex) => ({
              account: createAccountRepository(ex),
              users: createUserRepository(ex),
              tokens: createAccountTokenRepository(ex),
              outbox: createEmailOutboxRepository(ex),
              terms: createTermsAcceptanceRepository(ex),
              audit: createAuditRepository(ex),
            }),
            { ...hooks, workspaceId: () => tenantOrDefault().workspaceId },
          ),
          hasher: w.passwords ?? createArgon2Hasher(),
          guard: createSignupGuard({
            buckets: rateLimitBucketsFor(w),
            disposableDomains: loadDisposableDomains(),
            ...(signupCaptcha === null
              ? {}
              : { captcha: { verify: signupCaptcha.verify, failOpen: signupCaptcha.failOpen } }),
          }),
          termsVersion: w.termsVersion ?? DEFAULT_TERMS_VERSION,
          publicUrl: w.publicUrl,
          ...ssoEnforcement,
          ...(orgInvites === undefined
            ? {}
            : { invitedAddress: (token: string) => orgInvites.invitedAddress(token) }),
        })
      : undefined;
  const signupMode = w.signup?.mode ?? 'open';
  const accessRouteList = production
    ? [
        accessRoutes(
          createAccessController({
            options: {
              tenancy: tenancyMode(),
              local: localOn,
              oidc: oidcOn,
              providers: [...(providerSignIn?.providers ?? [])],
              signup:
                (signupService !== undefined || providerSignIn !== undefined) &&
                signupMode === 'open',
              password_reset: accountEmail !== null && localOn,
              captcha_site_key:
                signupService === undefined ? null : (signupCaptcha?.siteKey ?? null),
              terms_version: w.termsVersion ?? DEFAULT_TERMS_VERSION,
            },
            email: accountEmail,
            passwordReset: localOn,
            ...(signupService === undefined
              ? {}
              : { signup: { service: signupService, inviteOnly: signupMode === 'invite_only' } }),
          }),
          eventsDep,
        ),
      ]
    : [];
  // Validate and catalog are new routes, so like key management they exist only under production
  // and the graded route set and OpenAPI stay v1's (D-316).
  const workflowProjects = flagOn(flags.flags, 'RELAY_WORKSPACE_PROJECTS');
  const members = production
    ? createMembersService({
        workspaceId: currentWorkspaceId,
        lifetimesFor,
        uow: createUnitOfWork(
          w.db,
          (ex) => ({
            access: createAccessRepository(ex, currentScope()),
            members: createMembersRepository(ex, currentScope()),
            sessions: createSessionRepository(ex),
            // The request's workspace: multi mode's api role can't write the default's audit.
            audit: createAuditRepository(ex, currentScope()),
            ...(plansOn ? planReposFor(ex) : {}),
          }),
          hooks,
        ),
        ...(plansOn ? { planLimits: { log: w.logger } } : {}),
      })
    : undefined;
  const membersController =
    members === undefined
      ? undefined
      : createMembersController(inboundInvites(members, w.db), localOn || oidcOn || samlOn);
  if (production && w.catalogFiles === undefined) {
    throw new Error(
      'the production profile serves GET /catalog, so the api needs its catalog files',
    );
  }
  const templateStore =
    production && flagOn(flags.flags, 'RELAY_TEMPLATES') ? w.templates : undefined;
  // A missing store with the flag on is a wiring bug, not a reason to serve no routes.
  if (production && flagOn(flags.flags, 'RELAY_TEMPLATES') && templateStore === undefined) {
    throw new Error('RELAY_TEMPLATES is on but no templates were loaded');
  }
  const workspaceTemplatesOn = production && flagOn(flags.flags, 'RELAY_WORKSPACE_TEMPLATES');
  if (workspaceTemplatesOn && templateStore === undefined) {
    throw new Error(
      'RELAY_WORKSPACE_TEMPLATES shares the template gallery, so it needs RELAY_TEMPLATES on',
    );
  }
  const sandbox = createSandboxService({
    catalog: w.catalog,
    code: w.extension?.nodeTypes.includes('code') === true,
    omitNodeTypes: EXTENSION_TYPES.nodes.filter((t) => w.extension?.nodeTypes.includes(t) !== true),
    ...(w.stepCeiling === undefined ? {} : { stepCeiling: w.stepCeiling }),
    // Simulated call_operation steps send what a run would, from the pinned rows (D-1881).
    ...(w.extension?.nodeTypes.includes('call_operation') === true
      ? {
          operationReads: simulationOperationReads(
            createUnitOfWork(
              w.db,
              (ex) => ({ integrations: createIntegrationRepository(ex, currentScope()) }),
              hooks,
            ),
            w.logger,
          ),
        }
      : {}),
    validation: {
      ...publishFlags,
      // Publish turns these on with connections (workflow-service); simulation must match.
      httpRequestParams: connectionsOn,
      enforcedLimits: enforceLimits ? ['max_ai_tokens', 'timeout_seconds'] : [],
    },
  });
  // Workspace templates (REQ-345): their own routes, and a second source for the gallery.
  const workspaceTemplates =
    workspaceTemplatesOn && templateStore !== undefined
      ? createWorkspaceTemplateService({
          uow,
          sandbox,
          builtInIds: new Set(templateStore.list().map((t) => t.manifest.id)),
        })
      : undefined;
  // ai steps on the real model, through the workspace's routes (REQ-338); config refuses the flag
  // without the gateway and provider connections.
  const sandboxLive =
    flagOn(flags.flags, 'RELAY_SANDBOX_LIVE_AI') && w.aiGateway !== undefined
      ? sandboxLiveRoutes(
          createSandboxLiveController(
            createSandboxLiveService({
              sandbox,
              routes: routeService(w, w.aiGateway, hooks),
              defaultRoute: createAiDefaultRouteService({
                routes: routeService(w, w.aiGateway, hooks),
                uow: (workspaceId) =>
                  createUnitOfWork(
                    w.db,
                    (ex) => ({
                      settings: createSettingsRepository(ex, { workspaceId }),
                      audit: createAuditRepository(ex, { workspaceId }),
                    }),
                    { ...hooks, workspaceId },
                  ),
              }),
              uow: (workspaceId) =>
                createUnitOfWork(
                  w.db,
                  (ex) => ({ audit: createAuditRepository(ex, { workspaceId }) }),
                  { ...hooks, workspaceId },
                ),
              books: {
                book: flagOn(flags.flags, 'RELAY_COST_LEDGER'),
                budgets: flagOn(flags.flags, 'RELAY_AI_BUDGETS'),
                uow: (workspaceId) =>
                  createUnitOfWork(
                    w.db,
                    (ex) => ({ spend: createSimulationSpendRepository(ex, { workspaceId }) }),
                    { ...hooks, workspaceId },
                  ),
              },
            }),
          ),
        )
      : undefined;
  const templateService =
    templateStore === undefined
      ? undefined
      : createTemplateService({
          store: templateStore,
          sandbox,
          workflows,
          flagOn: (name) => flagOn(flags.flags, name),
          // Saved workspace templates join the same gallery (REQ-345 part two).
          ...(workspaceTemplates === undefined ? {} : { workspace: workspaceTemplates }),
        });
  const examplesOn = production && flagOn(flags.flags, 'RELAY_EXAMPLES');
  if (examplesOn && templateService === undefined) {
    throw new Error('RELAY_EXAMPLES loads templates, so it needs RELAY_TEMPLATES on');
  }
  const workflowController = createWorkflowController(workflows);
  const statsController = createStatsController(
    createStatsService({ uow, maxWindowDays: STATS_MAX_WINDOW_DAYS }),
  );
  // Bulk cancel and re-run (REQ-232, D-327): production only. Both the request and the
  // background processor use the trigger unit of work, which pins secrets when the store is on,
  // so a bulk re-run checks exactly what a single one does. The processor's copy has no hold cap.
  const bulk = w.bulk ?? DEFAULT_BULK;
  const bulkProcessor = production
    ? createBulkProcessor({
        uow: bgTriggerUow,
        cancel: createCancelService({ uow: bgUow }),
        triggers: bgTriggerService,
        perTick: bulk.ratePerSecond,
        everyMs: BULK_TICK_MS,
        log: w.logger,
        ...(w.metrics === undefined ? {} : { metrics: w.metrics }),
      })
    : undefined;
  const recoveryUow = production
    ? createUnitOfWork(
        w.db,
        (ex) => ({
          ...createRepositories(ex, currentScope()),
          recovery: createRecoveryRepository(ex, currentScope()),
          ...(plansOn ? planReposFor(ex) : {}),
        }),
        hooks,
      )
    : undefined;
  // Approval policies (REQ-287): the decision gets the policy repository in its own
  // transaction, so votes and the decision commit together; without the flag every gate is v1's.
  const approvalPoliciesOn = production && flagOn(flags.flags, 'RELAY_APPROVAL_POLICIES');
  const approvalUowFor = (h: ReturnType<typeof apiHooks>) =>
    createUnitOfWork(
      w.db,
      (ex) => ({
        ...createRepositories(ex, currentScope()),
        policies: createApprovalPolicyRepository(ex, currentScope()),
        members: createMembersRepository(ex, currentScope()),
        access: createAccessRepository(ex, currentScope()),
      }),
      h,
    );
  const approvalUow = approvalPoliciesOn ? approvalUowFor(hooks) : undefined;
  // The expiry sweeper's own copy, without the hold cap.
  const bgApprovalUow = approvalPoliciesOn ? approvalUowFor(bgHooks) : undefined;
  // Sample, pin and capture saves count against the plan's storage in multi mode (REQ-752).
  const sampleDeps = plansOn
    ? {
        uow: createUnitOfWork(
          w.db,
          (ex) => ({ ...createRepositories(ex, currentScope()), ...planReposFor(ex) }),
          hooks,
        ),
        planStorage: storageGate,
      }
    : { uow };
  // Sample capture sessions (REQ-336): the builder's routes and the public URL, both behind the flag.
  const sampleCaptures =
    production && w.catalogFiles !== undefined && flagOn(flags.flags, 'RELAY_SAMPLE_CAPTURE')
      ? createSampleCaptureController(createSampleCaptureService(sampleDeps))
      : undefined;
  // Node retry policies (REQ-584): the routes exist only with the flag; workers read the pins.
  const retryUow = production && flagOn(flags.flags, 'RELAY_RETRY_POLICIES') ? uow : undefined;
  const builderService = createBuilderService({
    uow,
    liveEdit: flagOn(flags.flags, 'RELAY_LIVE_EDIT'),
    gitWorkflows,
  });
  // REQ-562: the compiler writes into a builder draft only, so the graded route stays v1's.
  // REQ-754: in multi mode a live compiler runs on the operator's key only on a granted plan.
  const compileModel = w.operatorKeySpend?.compileModel ?? null;
  const compileFn =
    w.compile === undefined || compileModel === null
      ? w.compile
      : gatedCompile(w.compile, operatorKeyGateOf(w, hooks), compileModel);
  const describeService =
    compileFn === undefined
      ? undefined
      : createDescribeDraftService({ compile: compileFn, builder: builderService });
  // Flags are recorded either way; they go out as deliveries only with RELAY_WEBHOOKS (REQ-598).
  const spendAnomalies: SpendAnomalySweeper | undefined =
    production && flagOn(flags.flags, 'RELAY_SPEND_ANOMALIES')
      ? createSpendAnomalySweeper({
          uow: createUnitOfWork(
            w.db,
            (ex) => ({
              spendAnomalies: createSpendAnomalyRepository(ex, currentScope()),
              webhookDerive: createWebhookDeriveRepository(ex),
            }),
            bgHooks,
          ),
          workspaceId: currentWorkspaceId,
          everyMs: SPEND_ANOMALY_SWEEP_MS,
          notify: flagOn(flags.flags, 'RELAY_WEBHOOKS'),
          log: w.logger,
        })
      : undefined;
  const aiDriftOn = production && flagOn(flags.flags, 'RELAY_AI_DRIFT');
  // Flags are recorded either way; they go out as deliveries only with RELAY_WEBHOOKS (D-1812).
  const aiDrift: AiDriftSweeper | undefined = aiDriftOn
    ? createAiDriftSweeper({
        uow: createUnitOfWork(
          w.db,
          (ex) => ({
            aiDrift: createAiDriftRepository(ex, currentScope()),
            webhookDerive: createWebhookDeriveRepository(ex),
          }),
          bgHooks,
        ),
        workspaceId: currentWorkspaceId,
        everyMs: AI_DRIFT_SWEEP_MS,
        notify: flagOn(flags.flags, 'RELAY_WEBHOOKS'),
        log: w.logger,
      })
    : undefined;
  // AI insights read the ledger; the weekly digest is stored either way and sent only with
  // RELAY_WEBHOOKS (REQ-599).
  // Built twice: the routes' copy carries the cap, the digest sweeper's doesn't.
  const insightsOn =
    production &&
    flagOn(flags.flags, 'RELAY_AI_INSIGHTS') &&
    flagOn(flags.flags, 'RELAY_COST_LEDGER');
  const insightServiceFor = (h: ReturnType<typeof apiHooks>, base: typeof uow): AiInsightService =>
    createAiInsightService({
      uow: createUnitOfWork(
        w.db,
        (ex) => ({ aiInsights: createAiInsightRepository(ex, currentScope()) }),
        h,
      ),
      forecast: createAiSpendForecastService({ uow: base }),
      ...(spendAnomalies === undefined ? {} : { anomalies: base }),
    });
  const insightService = insightsOn ? insightServiceFor(hooks, uow) : undefined;
  const bgInsightService = insightsOn ? insightServiceFor(bgHooks, bgUow) : undefined;
  const digestUowFor = (h: ReturnType<typeof apiHooks>) =>
    createUnitOfWork(
      w.db,
      (ex) => ({
        aiInsightDigests: createAiInsightDigestRepository(ex, currentScope()),
        webhookDerive: createWebhookDeriveRepository(ex),
      }),
      h,
    );
  const digestUow = digestUowFor(hooks);
  // The config refuses the wording flag without the gateway and secrets; main.ts passes both then.
  const insightWorder =
    insightService !== undefined &&
    flagOn(flags.flags, 'RELAY_AI_INSIGHTS_WORDING') &&
    w.routeChat !== undefined &&
    w.secretCipher !== undefined
      ? createInsightWorder({
          uow: createUnitOfWork(
            w.db,
            (ex) => ({
              settings: createSettingsRepository(ex, currentScope()),
              runKeys: createAiRunKeyRepository(ex, currentScope()),
              secretReads: createSecretReader(ex),
            }),
            bgHooks,
          ),
          cipher: w.secretCipher,
          chat: w.routeChat,
          workspaceId: currentWorkspaceId,
          log: w.logger,
        })
      : undefined;
  const insightDigests: InsightDigestSweeper | undefined =
    bgInsightService === undefined
      ? undefined
      : createInsightDigestSweeper({
          uow: digestUowFor(bgHooks),
          insights: bgInsightService,
          ...(insightWorder === undefined ? {} : { worder: insightWorder }),
          workspaceId: currentWorkspaceId,
          everyMs: INSIGHT_DIGEST_SWEEP_MS,
          notify: flagOn(flags.flags, 'RELAY_WEBHOOKS'),
          log: w.logger,
        });
  // Who may join (REQ-729, D-2400): the install's policy in single mode, each org's in multi.
  const accessPolicyController = createAccessPolicyController({
    sessions: loginService,
    policies: createAccessPolicyService({
      multi: () => tenancyMode() === 'multi',
      orgs: orgStore,
      policies: guardDatabase(createAccessPolicyRepository(w.db), 'access policy lookup failed'),
      sso: guardDatabase(createOrgSsoRepository(w.db), 'org SSO lookup failed'),
      installUow: createUnitOfWork(
        w.db,
        (ex) => ({
          policies: createAccessPolicyRepository(ex),
          audit: createAuditRepository(ex, currentScope()),
        }),
        hooks,
      ),
      installSso: () => ({
        provider: oidcOn ? 'oidc' : samlOn ? 'saml' : 'none',
        issuer: oidcOn
          ? (w.oidcPolicy?.issuer ?? null)
          : samlOn
            ? (w.saml?.idpIssuer ?? null)
            : null,
        // With local passwords off, everyone signs in through the provider.
        enforced: (oidcOn || samlOn) && !localOn,
      }),
      envPolicy: w.accessPolicy ?? null,
    }),
  });
  const authoringRoutes =
    production && w.catalogFiles !== undefined
      ? [
          workflowValidateRoutes(workflowController),
          catalogRoutes(createCatalogController(w.catalogFiles, createMemoryCache())),
          builderRoutes(createBuilderController(builderService, describeService)),
          sampleRoutes(createSampleController(createSampleService(sampleDeps))),
          ...(sampleCaptures === undefined ? [] : [sampleCaptureRoutes(sampleCaptures)]),
          ...(flagOn(flags.flags, 'RELAY_BUILDER_PRESENCE')
            ? [
                builderPresenceRoutes(
                  createBuilderPresenceController(
                    createBuilderPresenceService({
                      uow: createUnitOfWork(
                        w.db,
                        (ex) => ({
                          ...createRepositories(ex, currentScope()),
                          users: createUserRepository(ex),
                          apiKeys: createApiKeyRepository(ex, currentScope()),
                        }),
                        hooks,
                      ),
                    }),
                  ),
                ),
              ]
            : []),
          testCaseRoutes(
            createTestCaseController(
              createTestCaseService({
                uow,
                sandbox,
                catalog: w.catalog,
                extension: w.extension ?? null,
              }),
            ),
          ),
          workflowDiscoveryRoutes(workflowController),
          ...(flagOn(flags.flags, 'RELAY_STEP_COMMENTS')
            ? [
                stepCommentRoutes(
                  createStepCommentController(
                    createStepCommentService({
                      uow: createUnitOfWork(
                        w.db,
                        (ex) => ({
                          ...createRepositories(ex, currentScope()),
                          users: createUserRepository(ex),
                          apiKeys: createApiKeyRepository(ex, currentScope()),
                          members: createMembersRepository(ex, currentScope()),
                        }),
                        hooks,
                      ),
                    }),
                  ),
                ),
              ]
            : []),
          versionRoutes(createVersionController(workflows)),
          workflowStatsRoutes(statsController),
          ...(failureRouter === undefined ? [] : [failureStatsRoutes(statsController)]),
          ...(flagOn(flags.flags, 'RELAY_COST_LEDGER')
            ? [
                aiSpendRoutes(statsController),
                aiSpendForecastRoutes(
                  createAiSpendForecastController(createAiSpendForecastService({ uow })),
                ),
              ]
            : []),
          ...(flagOn(flags.flags, 'RELAY_AI_BUDGETS')
            ? [aiBudgetRoutes(createAiBudgetController(createAiBudgetService({ uow })))]
            : []),
          ...(flagOn(flags.flags, 'RELAY_KNOWLEDGE_BASE')
            ? [
                knowledgeBaseRoutes(
                  createKnowledgeBaseController(
                    knowledgeBaseServiceOf(
                      w,
                      hooks,
                      plansOn ? { reposFor: planReposFor, gate: storageGate } : undefined,
                    ),
                  ),
                ),
              ]
            : []),
          ...(flagOn(flags.flags, 'RELAY_EVAL_SUITES')
            ? [
                evalSuiteRoutes(
                  createEvalSuiteController(
                    createEvalSuiteService({ uow, promptRegistry: promptsOn }),
                  ),
                  createEvalRunController(
                    createEvalRunService({
                      uow,
                      // A run calls a route only where the gateway serves them (REQ-500 part three).
                      ...(w.aiGateway !== undefined &&
                      flagOn(flags.flags, 'RELAY_AI_GATEWAY') &&
                      flagOn(flags.flags, 'RELAY_PROVIDER_CONNECTIONS')
                        ? { routes: routeService(w, w.aiGateway, hooks) }
                        : {}),
                    }),
                  ),
                  // Runs live in the request's workspace, as the eval repositories above do.
                  currentWorkspaceId,
                ),
              ]
            : []),
          ...(insightService === undefined
            ? []
            : [
                aiInsightRoutes(
                  createAiInsightController(
                    insightService,
                    createAiInsightDigestService({ uow: digestUow }),
                  ),
                ),
              ]),
          ...(spendAnomalies === undefined
            ? []
            : [
                spendAnomalyRoutes(
                  createSpendAnomalyController(createSpendAnomalyService({ uow })),
                ),
              ]),
          rerunRoutes(
            createRerunController(
              triggerService,
              createRerunPreviewService(uow, w.catalog, declarations),
            ),
          ),
          bulkActionRoutes(
            createBulkActionController(
              createBulkActionService({ uow: triggerUow, maxRuns: bulk.maxRuns }),
            ),
          ),
          auditRoutes(
            createAuditController(
              createAuditReadService({
                uow: createUnitOfWork(
                  w.db,
                  (ex) => ({
                    auditRead: createAuditReadRepository(ex, currentScope()),
                    audit: createAuditRepository(ex, currentScope()),
                  }),
                  hooks,
                ),
                workspaceId: currentWorkspaceId,
                pageKey: toAuditPageKey,
                exportMax: AUDIT_EXPORT_MAX,
                verifyMax: AUDIT_VERIFY_MAX,
              }),
            ),
          ),
          decisionLogRoutes(
            createDecisionLogController(
              createDecisionLogService({
                uow,
                workspaceId: currentWorkspaceId,
                pageKey: toApprovalPageKey,
                exportMax: DECISION_LOG_EXPORT_MAX,
              }),
            ),
          ),
          // Approval timing (REQ-489): deadlines only with policies, as decisions use them.
          approvalSlaRoutes(
            createApprovalSlaController(
              createApprovalSlaService({
                uow: createUnitOfWork(
                  w.db,
                  (ex) => ({ sla: createApprovalSlaRepository(ex, currentScope()) }),
                  hooks,
                ),
                policies: approvalUow !== undefined,
              }),
            ),
          ),
          // Risk per workflow version (REQ-601, D-1576): read-only.
          workflowRiskRoutes(
            createWorkflowRiskController(
              createWorkflowRiskService({
                uow: createUnitOfWork(
                  w.db,
                  (ex) => ({
                    workflows: createWorkflowRepository(ex, currentScope()),
                    ...(flagOn(flags.flags, 'RELAY_AI_BUDGETS')
                      ? { budgets: createAiBudgetRepository(ex, currentScope()) }
                      : {}),
                  }),
                  hooks,
                ),
                ...(riskDeclarations === undefined ? {} : { declarations: riskDeclarations }),
              }),
            ),
          ),
          // AI step health per workflow (REQ-376, D-1811): read-only.
          aiHealthRoutes(
            createAiHealthController(
              createAiHealthService({
                uow: createUnitOfWork(
                  w.db,
                  (ex) => ({
                    workflows: createWorkflowRepository(ex, currentScope()),
                    aiHealth: createAiHealthRepository(ex, currentScope()),
                    ...(aiDriftOn ? { aiDrift: createAiDriftRepository(ex, currentScope()) } : {}),
                  }),
                  hooks,
                ),
              }),
            ),
          ),
          securityPostureRoutes(createSecurityPostureController(securityPosture)),
          // Accepted risks (REQ-602, D-1577): audited writes, never on a run path.
          securityAcceptanceRoutes(
            createSecurityAcceptanceController(
              createSecurityAcceptanceService({
                uow: createUnitOfWork(
                  w.db,
                  (ex) => ({
                    acceptances: createSecurityAcceptanceRepository(ex, currentScope()),
                    audit: createAuditRepository(ex, currentScope()),
                  }),
                  hooks,
                ),
                posture: securityPosture,
              }),
            ),
          ),
          ...(schedules === undefined ? [] : [scheduleRoutes(createScheduleController(schedules))]),
          ...(intakeHoldOn
            ? [
                intakeHoldRoutes(
                  createIntakeHoldController(createIntakeHoldService({ uow, maxHeldRuns })),
                ),
              ]
            : []),
          // Stripe Checkout and Portal (REQ-771 part three): RELAY_BILLING with a Stripe key.
          ...(w.billing?.checkout === undefined || w.billing.checkout === null
            ? []
            : [
                billingRoutes(
                  createBillingController(
                    createBillingService({
                      uow: createUnitOfWork(
                        w.db,
                        (ex) => ({
                          billingAccounts: createBillingAccountRepository(ex, currentScope()),
                          audit: createAuditRepository(ex, currentScope()),
                        }),
                        hooks,
                      ),
                      stripe:
                        w.billing.stripe ??
                        createStripeClient({
                          secretKey: w.billing.checkout.secretKey,
                          timeoutMs: STRIPE_TIMEOUT_MS,
                          signal: shutdownSignal,
                        }),
                      prices: {
                        team: w.billing.checkout.teamPriceId,
                        teamYearly: w.billing.checkout.teamYearlyPriceId ?? undefined,
                      },
                      returnUrl: w.billing.checkout.returnUrl,
                    }),
                  ),
                ),
              ]),
          // Who may join the install (REQ-729): registered in both modes; multi mode answers 404.
          installAccessRoutes(accessPolicyController),
          // Run retention (REQ-267, D-328): production with RELAY_RETENTION on.
          ...(flagOn(flags.flags, 'RELAY_RETENTION')
            ? [
                retentionRoutes(
                  createRetentionController(
                    createRetentionService({
                      uow,
                      workspaceId: currentWorkspaceId,
                      purgeConfigured: w.purgeDb !== undefined,
                    }),
                  ),
                ),
                erasureRoutes(
                  createErasureController(
                    createErasureService({
                      // No relay.workspace_id: the purge role's policies don't read it, so the
                      // repository's own workspace filter keeps an erasure to its workspace.
                      purgeUow:
                        w.purgeDb === undefined
                          ? null
                          : createUnitOfWork(w.purgeDb, (ex) => ({
                              purge: createPurgeRepository(ex, currentScope()),
                            })),
                      apiUow: uow,
                      workspaceId: currentWorkspaceId,
                      batch: w.purgeBatch ?? DEFAULT_PURGE_BATCH,
                    }),
                  ),
                ),
              ]
            : []),
        ]
      : [];
  // Approval receipts (REQ-383): both units of work carry the receipts store.
  const approvalReceipts = production && flagOn(flags.flags, 'RELAY_APPROVAL_RECEIPTS');
  const approvalServiceFor = (u: NonNullable<typeof approvalUow> | typeof uow) =>
    createApprovalService({
      uow: u,
      receipts: approvalReceipts,
      pageKey: toApprovalPageKey,
      ...metricsDep(w.metrics),
      noSelfApproval: flagOn(flags.flags, 'RELAY_NO_SELF_APPROVAL'),
      ...(approvalUow === undefined ? {} : { formCheck: createInputChecker({ root: ['form'] }) }),
    });
  const approvalService = approvalServiceFor(approvalUow ?? uow);
  // Expiry rejects through the same service as POST /approvals/{id}/reject (REQ-287 part three).
  const approvalExpiry =
    bgApprovalUow === undefined
      ? undefined
      : createApprovalExpirySweeper({
          uow: bgApprovalUow,
          approvals: approvalServiceFor(bgApprovalUow),
          everyMs: APPROVAL_EXPIRY_SWEEP_MS,
          batch: 100,
          log: w.logger,
        });
  const emailLinks = emailApprovalRoutesFor(w, hooks, {
    on: flagOn(flags.flags, 'RELAY_EMAIL_APPROVALS'),
    approvals: approvalService,
    access,
  });
  // Notices go out as deliveries, so they need the endpoints RELAY_WEBHOOKS turns on.
  const approvalReminders =
    approvalUow === undefined || !flagOn(flags.flags, 'RELAY_WEBHOOKS')
      ? undefined
      : createApprovalReminderSweeper({
          uow: createUnitOfWork(
            w.db,
            (ex) => ({
              policies: createApprovalPolicyRepository(ex, currentScope()),
              webhookDerive: createWebhookDeriveRepository(ex),
            }),
            bgHooks,
          ),
          everyMs: APPROVAL_REMINDER_SWEEP_MS,
          batch: 200,
          log: w.logger,
        });
  const chatDeps = {
    approvals: approvalService,
    access,
    ...(sessions.requiresTotpEnrolment === undefined
      ? {}
      : {
          mustEnrolTotp: async (userId: string, role: WorkspaceRole) =>
            ((await sessions.requiresTotpEnrolment?.(userId, role)) ?? false) !== false,
        }),
  };
  const teams = teamsRoutesFor(w, hooks, {
    on: flagOn(flags.flags, 'RELAY_TEAMS_APPROVALS'),
    ...chatDeps,
  });
  const slack = slackRoutesFor(w, hooks, {
    on: flagOn(flags.flags, 'RELAY_SLACK_APPROVALS'),
    ...chatDeps,
  });
  // One service for the platform's recover routes and the trial's (REQ-581, REQ-585).
  const recovery =
    recoveryUow !== undefined && flagOn(flags.flags, 'RELAY_RECOVERY')
      ? createRecoveryService({
          uow: recoveryUow,
          catalog: w.catalog,
          extension: w.extension ?? null,
          stepCeiling: w.stepCeiling ?? DEFAULT_STEP_CEILING,
          ...(declarations === undefined ? {} : { declarations }),
          ...(secretBindingsOn
            ? {
                // Its own short transaction, so the workspace RLS setting applies to the read.
                callerTenant: async (actor) => {
                  const keyId = actor.actorType === 'api_key' ? actor.actorId : null;
                  if (keyId === null) return null;
                  const read = await createUnitOfWork(
                    w.db,
                    (ex) => ({ apiKeys: createApiKeyRepository(ex, currentScope()) }),
                    hooks,
                  ).transaction(async ({ apiKeys }) => ({
                    ok: true,
                    tenant: await apiKeys.tenantOf(keyId),
                  }));
                  return read.tenant;
                },
              }
            : {}),
          ...(priorityOn
            ? { priorityOffsetMs: w.priorityOffsetMs ?? DEFAULT_PRIORITY_OFFSET_MS }
            : {}),
          ...(concurrencyKeysOn ? { concurrencyKeys: true } : {}),
          ...(throttleKeysOn ? { throttleKeys: true } : {}),
          ...(admissionOn
            ? {
                admission: {
                  maxReadyJobs: w.maxReadyJobs ?? DEFAULT_MAX_READY_JOBS,
                  onRefused: () => w.metrics?.queueFull('recovery'),
                },
              }
            : {}),
          ...(intakeHoldOn ? { intakeHold: { maxHeldRuns } } : {}),
          ...(plansOn ? { planLimits: { log: w.logger } } : {}),
          ...(billingOn
            ? {
                overdueSince: async () => {
                  const read = await createUnitOfWork(
                    w.db,
                    (ex) => ({ billingHolds: createBillingHoldRepository(ex, currentScope()) }),
                    hooks,
                  ).transaction(async ({ billingHolds }) => ({
                    ok: true,
                    since: await billingHolds.readOnlySince(BILLING_GRACE_DAYS),
                  }));
                  return read.since;
                },
              }
            : {}),
          // A recovered run is a new run, so a suspended org's is refused too (REQ-780).
          ...(suspensionOn
            ? {
                suspendedSince: async () => {
                  const read = await createUnitOfWork(
                    w.db,
                    (ex) => ({ orgSuspensions: createOrgSuspensionRepository(ex, currentScope()) }),
                    hooks,
                  ).transaction(async ({ orgSuspensions }) => ({
                    ok: true,
                    since: await orgSuspensions.suspendedSince(),
                  }));
                  return read.since;
                },
              }
            : {}),
        })
      : null;
  const demoOn = flagOn(flags.flags, 'RELAY_HOSTED_DEMO');
  if (flagOn(flags.flags, 'RELAY_BYOK') && w.byok === undefined) {
    throw new Error('RELAY_BYOK is on but the api was wired without its add-on service');
  }
  const addons = w.byok === undefined ? undefined : createAddonController(w.byok);
  const demo = demoRoutesFor(w, hooks, {
    on: demoOn,
    triggers: triggerService,
    approvals: approvalService,
    recovery,
    addons,
  });
  // Cookie routes outside the platform group count against the session bucket (REQ-787, D-2625).
  const sessionLimit = sessionCookieRateLimit({
    sessions,
    limiter: rateLimiter ?? null,
    ...eventsDep,
  });
  const sessionLimited = (group: readonly RouteRegistrar[]): RouteRegistrar[] =>
    group.length === 0 ? [] : [withSessionLimit(sessionLimit, group)];
  return {
    logger: w.logger,
    ...(scheduler === undefined ? {} : { scheduler }),
    ...(failureRouter === undefined ? {} : { failureRouter }),
    ...(bulkProcessor === undefined ? {} : { bulkProcessor }),
    ...(approvalExpiry === undefined ? {} : { approvalExpiry }),
    ...(approvalReminders === undefined ? {} : { approvalReminders }),
    ...(childRuns === undefined ? {} : { childRuns }),
    ...(spendAnomalies === undefined ? {} : { spendAnomalies }),
    ...(aiDrift === undefined ? {} : { aiDrift }),
    ...(insightDigests === undefined ? {} : { insightDigests }),
    apiKeys,
    sessions,
    access,
    ...(securityEvents === undefined ? {} : { securityEvents }),
    ...(rateLimiter === undefined ? {} : { rateLimiter }),
    ...(orgRates === null ? {} : { orgOf: async () => (await orgRates.current())?.orgId ?? null }),
    publicRoutes: [
      opsRoutes(ops),
      // A hosted trial takes no webhooks (D-1457): the seeded secrets are public, and a re-seed
      // or a missing proxy rule would otherwise reopen a way in past every demo limit.
      webhookRoutes(triggers, {
        signing: secretsOn,
        inputCheck: usageOn,
        limiter: rateLimiter ?? null,
        admission: admissionOn,
        inboundEmail: flagOn(flags.flags, 'RELAY_INBOUND_EMAIL'),
        closed: demoOn,
        ...(tenancyMode() === 'multi'
          ? { tenantOf: (id: string) => tenantLookup.workspaceOfWorkflow(id) }
          : {}),
        ...eventsDep,
      }),
      // Owns GET /auth/session, which REQ-787 leaves uncounted (D-2327), so outside the limit.
      ...loginRoutes,
      ...sessionLimited(accountRouteList),
      ...sessionLimited(accessRouteList),
      // Its routes are added directly, not in a plugin of their own, so the hook goes on each.
      ...(providerRouteList.length === 0
        ? []
        : [withSessionLimitOnRoutes(sessionLimit, providerRouteList)]),
      // The switcher's org routes act on the signed-in person, so they need a sign-in (REQ-731).
      ...(production && loginRoutes.length > 0
        ? sessionLimited([
            orgRoutes(
              createOrgController({
                sessions: loginService,
                ...(orgInvites === undefined ? {} : { invites: orgInvites }),
                orgs: createOrgService({
                  orgs: orgStore,
                  ...(orgInvites === undefined ? {} : { invites: orgInvites }),
                  multi: () => tenancyMode() === 'multi',
                  newId: newTenantId,
                  // A new workspace counts against its org's plan, read in one of the org's
                  // workspaces since org routes carry none (REQ-752, D-2185).
                  ...(plansOn
                    ? {
                        planLimits: {
                          log: w.logger,
                          uow: (workspaceId: string) =>
                            createUnitOfWork(
                              w.db,
                              (ex) => ({
                                plans: createOrgPlanRepository(ex, { workspaceId }),
                                planUsage: createPlanUsageRepository(ex, {
                                  counters: planCounters,
                                }),
                                orgs: createOrgRepository(ex),
                              }),
                              { ...hooks, workspaceId },
                            ),
                        },
                      }
                    : {}),
                  // The usage page (REQ-755) in both modes, read in one of the org's workspaces.
                  usage: {
                    uow: (workspaceId: string) =>
                      createUnitOfWork(
                        w.db,
                        (ex) => ({
                          plans: createOrgPlanRepository(ex, { workspaceId }),
                          usage: createOrgUsageRepository(ex, { counters: planCounters }),
                        }),
                        { ...hooks, workspaceId },
                      ),
                  },
                }),
              }),
              { ...eventsDep, invites: orgInvites !== undefined },
            ),
          ])
        : []),
      // An org's who-may-join policy (REQ-729): both modes, single mode answers 404.
      ...(production && loginRoutes.length > 0
        ? sessionLimited([orgAccessRoutes(accessPolicyController, eventsDep)])
        : []),
      // Per-org SSO settings (REQ-736): RELAY_ORG_SSO, secrets sealed under the KEK. Registered in
      // both modes like POST /orgs; single mode refuses, since there SSO is install-wide.
      ...(production &&
      loginRoutes.length > 0 &&
      flagOn(flags.flags, 'RELAY_ORG_SSO') &&
      w.totpSealer !== undefined
        ? sessionLimited([
            orgSsoRoutes(
              createOrgSsoController({
                sessions: loginService,
                sso: createOrgSsoService({
                  orgs: orgStore,
                  samlSp: (orgId) =>
                    w.publicUrl === undefined || w.publicUrl === null
                      ? null
                      : orgSamlSp(w.publicUrl, orgId),
                  multi: () => tenancyMode() === 'multi',
                  sso: guardDatabase(createOrgSsoRepository(w.db), 'org SSO lookup failed'),
                  sealer: w.totpSealer,
                  dns: w.orgSsoDns ?? createTxtResolver({ timeoutMs: 3_000 }),
                  newChallenge: () => newToken(24),
                }),
              }),
              eventsDep,
            ),
          ])
        : []),
      // Sign-in through an org's own provider (REQ-736 part two): needs the public URL for the
      // callback the org registers at its provider.
      ...(production &&
      loginRoutes.length > 0 &&
      flagOn(flags.flags, 'RELAY_ORG_SSO') &&
      w.totpSealer !== undefined &&
      w.publicUrl !== undefined &&
      w.publicUrl !== null
        ? [
            orgSsoLoginRoutes(
              createOrgSsoLoginController(
                createOrgSsoLoginService({
                  multi: () => tenancyMode() === 'multi',
                  lookup: guardDatabase(
                    createOrgSsoSignInRepository(w.db),
                    'org SSO sign-in lookup failed',
                  ),
                  opener: w.totpSealer,
                  providers:
                    w.orgSsoProviders ??
                    createOrgProviderFactory({
                      redirectUrl: new URL(`${w.publicUrl}/auth/sso/callback`),
                      timeoutMs: ORG_SSO_TIMEOUT_MS,
                      fetch: createGuardedFetch({
                        dispatcher: createSsrfGuardedAgent({ allow: [] }),
                        timeoutMs: ORG_SSO_TIMEOUT_MS,
                        maxBytes: 1_000_000,
                      }),
                    }),
                  // An org's SAML IdP (REQ-737 part two): replays refused through the database
                  // as the install-wide ACS does.
                  samlProviders: createOrgSamlProviderFactory({
                    publicUrl: w.publicUrl,
                    replay: guardDatabase(
                      createSamlReplayRepository(w.db),
                      'SAML replay check failed',
                    ),
                  }),
                  uow: createUnitOfWork(
                    w.db,
                    (ex) => ({
                      users: createUserRepository(ex),
                      sso: createOrgSsoSignInRepository(ex),
                      sessions: createSessionRepository(ex),
                      audit: createAuditRepository(ex),
                    }),
                    // As login: before any tenant is known, in the install's default workspace.
                    { ...hooks, workspaceId: () => tenantOrDefault().workspaceId },
                  ),
                  // As login's: the install's default workspace's limits (D-2007).
                  lifetimesFor: () => runAsTenant(tenantOrDefault(), lifetimesFor),
                  requireTotpForAdmins: () => runAsTenant(tenantOrDefault(), requireTotpForAdmins),
                  newUserId: () => `usr_${randomUUID()}`,
                  log: w.logger,
                  inFlight: refusals,
                }),
                loginService,
              ),
            ),
          ]
        : []),
      ...(membersController === undefined ? [] : [inviteAcceptanceRoute(membersController)]),
      ...slack.open,
      ...teams.open,
      // Stripe's webhook (REQ-771): the database function owns every write it makes.
      ...(w.billing === undefined
        ? []
        : [
            billingWebhookRoutes({
              controller: createBillingWebhookController(
                createStripeWebhookService({
                  billing: createBillingRepository(w.db),
                  secrets: w.billing.webhookSecrets,
                }),
              ),
            }),
          ]),
      ...demo,
      // The platform operator (REQ-780): multi mode with RELAY_OPERATOR_USER_IDS set.
      ...(suspensionOn && (w.operatorUserIds ?? []).length > 0
        ? [
            operatorRoutes(
              createOperatorController(
                createOperatorService({ repo: createOperatorRepository(w.db) }),
              ),
              {
                operatorUserIds: w.operatorUserIds ?? [],
                sessions,
                ...eventsDep,
                ...(supportAccess === undefined ? {} : { support: supportAccess }),
              },
            ),
          ]
        : []),
      ...(sampleCaptures === undefined
        ? []
        : [
            captureRoutes(sampleCaptures, {
              limiter: rateLimiter ?? null,
              ...(tenancyMode() === 'multi'
                ? { tenantOf: (token: string) => tenantLookup.workspaceOfCapture(sha256(token)) }
                : {}),
              ...eventsDep,
            }),
          ]),
    ],
    platformRoutes: [
      opsFlagsRoutes(ops),
      ...(addons === undefined ? [] : [addonPlatformRoutes(addons)]),
      ...(production && flagOn(flags.flags, 'RELAY_SETUP_WIZARD')
        ? [
            setupRoutes(
              createSetupController(
                createSetupService(
                  createUnitOfWork(
                    w.db,
                    (ex) => ({
                      audit: createAuditRepository(ex, currentScope()),
                      workflows: createWorkflowRepository(ex, currentScope()),
                      settings: createSettingsRepository(ex, currentScope()),
                      ...(plansOn ? planReposFor(ex) : {}),
                    }),
                    hooks,
                  ),
                  plansOn ? { planLimits: true } : {},
                ),
              ),
            ),
          ]
        : []),
      ...(membersController === undefined ? [] : [membersRoutes(membersController)]),
      ...(supportAccess === undefined ? [] : [supportAccessRoutes(supportAccess)]),
      ...(production
        ? [
            featuresRoutes(flags.flags),
            settingsRoutes(createSettingsController(settings)),
            opsClientErrorRoutes(
              createClientErrorController(createClientErrorService(w.errors ?? null)),
            ),
            opsHealthRoutes(
              createHealthController(
                createHealthService({
                  uow: createUnitOfWork(
                    w.db,
                    (ex) => ({
                      health: createHealthRepository(ex),
                      retention: createRetentionRepository(ex, currentScope()),
                    }),
                    hooks,
                  ),
                  knownMigrations: w.knownMigrations ?? bundledMigrations(),
                  retention: flagOn(flags.flags, 'RELAY_RETENTION')
                    ? {
                        batch: w.purgeBatch ?? DEFAULT_PURGE_BATCH,
                        purgeConfigured: w.purgeDb !== undefined,
                      }
                    : null,
                  freshSeconds: PRESENCE_FRESH_SECONDS,
                  // Without the config's facts the block is left out rather than guessed.
                  ...(w.instance === undefined
                    ? {}
                    : {
                        instance: {
                          ...w.instance,
                          profile: flags.profile,
                          uptimeSeconds: () => process.uptime(),
                        },
                      }),
                }),
              ),
            ),
          ]
        : []),
      compileRoutes(
        createCompileController(
          compileFn === undefined
            ? undefined
            : createCompileService({ compile: compileFn, workflows }),
        ),
        production,
      ),
      // Ahead of the workflow routes, so the literal /workflows/validate reads as its own route.
      ...authoringRoutes,
      sandboxRoutes(createSandboxController(sandbox)),
      ...(sandboxLive === undefined ? [] : [sandboxLive]),
      ...(templateService !== undefined
        ? [templateRoutes(createTemplateController(templateService))]
        : []),
      // Example workflows (REQ-346): production with RELAY_EXAMPLES (and so RELAY_TEMPLATES) only.
      ...(examplesOn && templateService !== undefined
        ? [
            exampleRoutes(
              createExampleController(createExampleService({ uow, templates: templateService })),
            ),
          ]
        : []),
      // Workspace templates (REQ-345): production with RELAY_WORKSPACE_TEMPLATES only.
      ...(workspaceTemplates !== undefined
        ? [workspaceTemplateRoutes(createWorkspaceTemplateController(workspaceTemplates))]
        : []),
      hierarchyRoutes(
        createHierarchyController(
          createHierarchyService({
            uow: (workspaceId) =>
              createUnitOfWork(
                w.db,
                (tx) => ({
                  hierarchy: createHierarchyRepository(tx, workspaceId),
                  audit: createAuditRepository(tx, { workspaceId }),
                  access: createAccessRepository(tx, { workspaceId }),
                }),
                { ...hooks, workspaceId },
              ),
          }),
        ),
        flags,
      ),
      workflowRoutes(workflowController, production && workflowProjects),
      manualTriggerRoutes(triggers, {
        idempotencyKeys,
        inputCheck: usageOn,
        admission: admissionOn,
      }),
      ...(approvalUow === undefined
        ? []
        : [
            approvalPolicyRoutes(
              createApprovalPolicyController(createApprovalPolicyService({ uow: approvalUow })),
            ),
            approvalPreviewRoutes(
              createApprovalPreviewController(
                createApprovalPreviewService({
                  uow: approvalUow,
                  noSelfApproval: flagOn(flags.flags, 'RELAY_NO_SELF_APPROVAL'),
                  maxPeople: MAX_PREVIEW_PEOPLE,
                }),
              ),
            ),
          ]),
      ...(retryUow === undefined
        ? []
        : [
            retryPolicyRoutes(
              createRetryPolicyController(createRetryPolicyService({ uow: retryUow })),
            ),
          ]),
      ...(promptsOn ? [promptRoutes(createPromptController(createPromptService({ uow })))] : []),
      ...(gitWorkflows
        ? [gitSourceRoutes(createGitSourceController(createGitSourceService({ uow })))]
        : []),
      ...(secretBindingsOn
        ? [
            secretBindingRoutes(
              createSecretBindingController(
                createSecretBindingService({
                  uow: createUnitOfWork(
                    w.db,
                    (ex) => ({
                      workflows: createWorkflowRepository(ex, currentScope()),
                      secretBindings: createWorkflowSecretBindingRepository(ex, currentScope()),
                      secrets: createSecretRepository(ex, currentScope()),
                      audit: createAuditRepository(ex, currentScope()),
                    }),
                    hooks,
                  ),
                }),
              ),
            ),
          ]
        : []),
      ...(draftReview
        ? [
            workflowReviewRoutes(
              createWorkflowReviewController(
                createWorkflowReviewService({
                  uow,
                  requiresReview: publishRequiresReview,
                  maxComments: REVIEW_COMMENTS_MAX,
                }),
              ),
            ),
          ]
        : []),
      // Promotion between deployments (REQ-590): production with RELAY_PROMOTIONS only.
      ...(flags.profile === 'production' && flagOn(flags.flags, 'RELAY_PROMOTIONS')
        ? [
            promotionRoutes(
              createPromotionController(
                createPromotionService({
                  uow: createUnitOfWork(
                    w.db,
                    (ex) => ({
                      workflows: createWorkflowRepository(ex, currentScope()),
                      audit: createAuditRepository(ex, currentScope()),
                      secrets: createSecretRepository(ex, currentScope()),
                      connections: createConnectionRepository(ex, currentScope()),
                      gitSources: createWorkflowGitSourceRepository(ex, currentScope()),
                    }),
                    hooks,
                  ),
                  environment: w.environment ?? null,
                  workflows,
                  workspaceId: currentWorkspaceId,
                  gitWorkflows,
                  ...eventsDep,
                }),
              ),
            ),
          ]
        : []),
      approvalRoutes(
        createApprovalController(
          approvalService,
          approvalReceipts ? createApprovalReceiptService({ uow }) : undefined,
        ),
        // Decision comments are v2 (REQ-214); graded keeps the v1 empty body.
        {
          comments: flags.profile === 'production',
          forms: approvalUow !== undefined,
          receipts: approvalReceipts,
        },
      ),
      cancelRoutes(createCancelController(createCancelService({ uow, ...metricsDep(w.metrics) }))),
      runRoutes(
        createRunController(
          createRunService({
            uow: recoveryUow ?? uow,
            pageKey: toRunPageKey,
            runLinks: production && flagOn(flags.flags, 'RELAY_SUBWORKFLOWS'),
            secretBindings: secretBindingsOn,
            // The same rule the retries card explains (REQ-386), so the list and card agree.
            retryCap: {
              workerMaxAttempts: retryPolicy(w.retryRule ?? WORKER_RETRY_DEFAULTS).maxAttempts,
              nodePolicies: retryUow !== undefined,
            },
          }),
        ),
        production,
      ),
      // REQ-382: only where keyed claims exist, so graded and flag-off apis have no such route.
      ...(production && concurrencyKeysOn
        ? [waitReasonRoutes(createWaitReasonController(createWaitReasonService({ uow })))]
        : []),
      ...(recovery === null ? [] : [recoveryRoutes(createRecoveryController(recovery))]),
      // REQ-386: explains a step's retries from the trace; production only, like the run version.
      ...(production
        ? [
            stepRetryRoutes(
              createStepRetryController(
                createStepRetryService({
                  uow,
                  workerRule: retryPolicy(w.retryRule ?? WORKER_RETRY_DEFAULTS),
                  nodePolicies: retryUow !== undefined,
                }),
              ),
            ),
          ]
        : []),
      // Delivery is v2 (REQ-284): graded has no wait_event step, so it has nothing to deliver to.
      ...(production && w.extension?.nodeTypes.includes('wait_event') === true
        ? [
            waitpointRoutes(
              createWaitpointController(
                createWaitpointService({ uow, maxDeliveries: MAX_WAIT_EVENT_DELIVERIES }),
              ),
            ),
          ]
        : []),
      statsRoutes(statsController, { production }),
      ...keyRoutes,
      ...secretsRoutes,
      ...connectionsRoutes,
      ...slack.platform,
      ...emailLinks,
      ...teams.platform,
      ...integrationsRoutes,
      ...aiRoutes,
      ...webhookEndpointRoutesFor(w, hooks, flagOn(flags.flags, 'RELAY_WEBHOOKS'), {
        spendAnomalies: spendAnomalies !== undefined,
        spendDigests: insightDigests !== undefined,
        aiDrift: aiDrift !== undefined,
      }),
      ...eventRoutesFor(w, uow, production && flagOn(flags.flags, 'RELAY_EVENT_STREAM')),
    ],
  };
}

const SLACK_REPLY_TIMEOUT_MS = 5_000;

/**
 * Posts a reply to a Slack press's `response_url` through the SSRF guard (REQ-461). The route has
 * already held the URL to https://hooks.slack.com.
 */
export function createSlackResponder(dispatcher: ExchangeOptions['dispatcher']): SlackResponder {
  return async (url, reply) => {
    const json =
      reply.kind === 'private'
        ? { response_type: 'ephemeral', replace_original: false, text: reply.text }
        : { replace_original: true, text: reply.text };
    const res = await exchange(
      { method: 'POST', url, headers: {}, json },
      {
        timeoutMs: SLACK_REPLY_TIMEOUT_MS,
        maxResponseBytes: CONNECTION_CHECK_MAX_BYTES,
        signal: shutdownSignal,
        dispatcher,
      },
    );
    if (res.status >= 300) throw new Error(`Slack answered ${String(res.status)} to a reply`);
  };
}

/** Microsoft's key documents are a few KB; a cap keeps a bad answer from filling memory. */
const BOT_FRAMEWORK_KEYS_MAX_BYTES = 256 * 1024;
const BOT_FRAMEWORK_FETCH_TIMEOUT_MS = 5_000;

/** GETs Microsoft's Bot Framework key documents (REQ-462) through the shared, capped exchange. */
export function createBotFrameworkFetch(
  dispatcher: ExchangeOptions['dispatcher'],
): (url: string, signal: AbortSignal) => Promise<unknown> {
  return async (url, signal) => {
    const res = await exchange(
      { method: 'GET', url, headers: { accept: 'application/json' } },
      {
        timeoutMs: BOT_FRAMEWORK_FETCH_TIMEOUT_MS,
        maxResponseBytes: BOT_FRAMEWORK_KEYS_MAX_BYTES,
        signal,
        dispatcher,
      },
    );
    if (res.status !== 200 || res.tooLarge || res.unparsedJson || typeof res.body !== 'object') {
      throw new Error(`GET ${url} gave no usable JSON (status ${String(res.status)})`);
    }
    return res.body;
  };
}

/**
 * The Teams bot's messaging endpoint (REQ-462 part one), only with RELAY_TEAMS_APPROVALS on. Its
 * tokens are checked against Microsoft's published Bot Framework keys.
 */
function teamsRoutesFor(
  w: Wiring,
  hooks: UnitOfWorkHooks,
  deps: {
    readonly on: boolean;
    readonly approvals: ApprovalService;
    readonly access: AccessResolver;
    readonly mustEnrolTotp?: (userId: string, role: WorkspaceRole) => Promise<boolean>;
  },
): { readonly platform: RouteRegistrar[]; readonly open: RouteRegistrar[] } {
  if (!deps.on) return { platform: [], open: [] };
  if (w.teams === undefined) {
    throw new Error('RELAY_TEAMS_APPROVALS is on but the api was wired without its Teams settings');
  }
  const service = createTeamsActivityService({
    uow: createUnitOfWork(
      w.db,
      (ex) => ({
        teamsConversations: createTeamsConversationRepository(ex, currentScope()),
        audit: createAuditRepository(ex, currentScope()),
      }),
      hooks,
    ),
  });
  const links = createTeamsLinkService({
    uow: createUnitOfWork(
      w.db,
      (ex) => ({
        teamsLinks: createTeamsLinkRepository(ex, currentScope()),
        audit: createAuditRepository(ex, currentScope()),
      }),
      hooks,
    ),
  });
  const presses = createTeamsPressService({
    uow: createUnitOfWork(
      w.db,
      (ex) => ({
        teamsLinks: createTeamsLinkRepository(ex, currentScope()),
        approvals: createApprovalRepository(ex, currentScope()),
      }),
      hooks,
    ),
    links,
    approvals: deps.approvals,
    access: deps.access,
    publicUrl: w.teams.publicUrl,
    ...(deps.mustEnrolTotp === undefined ? {} : { mustEnrolTotp: deps.mustEnrolTotp }),
  });
  const logger = w.logger;
  // Multi mode (REQ-713 part two): a press acts in its run's workspace. Installs and removals
  // name no workspace yet, so they act in the default one until bots are bound per workspace.
  const multi = tenancyMode() === 'multi';
  const lookup = createTenantLookupRepository(w.db);
  const open = [
    teamsActivityRoutes({
      controller: createTeamsActivityController(
        multi
          ? { receive: inDefaultWorkspace((e, log, source) => service.receive(e, log, source)) }
          : service,
        w.teams.tenantId,
        multi
          ? {
              press: inWorkspaceOf(
                ([p]) => lookup.workspaceOfRun(p.runId),
                (p: TeamsPress, log: Logger) => presses.press(p, log),
              ),
            }
          : presses,
      ),
      verifier:
        w.teams.verifier ??
        createBotFrameworkVerifier({
          appId: w.teams.appId,
          fetchJson: createBotFrameworkFetch(createSsrfGuardedAgent({ allow: [] })),
          onReload: (outcome, err) => {
            if (outcome === 'failed') logger.error({ err }, 'bot framework keys reload failed');
          },
        }),
    }),
  ];
  const conversations = createTeamsConversationService({
    uow: createUnitOfWork(
      w.db,
      (ex) => ({ teamsConversations: createTeamsConversationRepository(ex, currentScope()) }),
      hooks,
    ),
  });
  return {
    platform: [
      teamsLinkRoutes(createTeamsLinkController(links)),
      teamsConversationRoutes(createTeamsConversationController(conversations, teamsBotUrl)),
    ],
    open,
  };
}

/** Approval email links (REQ-464), only with RELAY_EMAIL_APPROVALS on: session-only preview and confirm. */
function emailApprovalRoutesFor(
  w: Wiring,
  hooks: UnitOfWorkHooks,
  deps: {
    readonly on: boolean;
    readonly approvals: ApprovalService;
    readonly access: AccessResolver;
  },
): RouteRegistrar[] {
  if (!deps.on) return [];
  if (w.emailApprovals === undefined) {
    throw new Error('RELAY_EMAIL_APPROVALS is on but the api was wired without its link secret');
  }
  const secret = w.emailApprovals.linkSecret;
  const service = createEmailApprovalLinkService({
    uow: createUnitOfWork(
      w.db,
      (ex) => ({
        approvals: createApprovalRepository(ex, currentScope()),
        users: createUserRepository(ex),
      }),
      hooks,
    ),
    approvals: deps.approvals,
    access: deps.access,
    verify: (token, nowSeconds) => verifyApprovalLink(secret, token, nowSeconds),
  });
  return [emailApprovalLinkRoutes(createEmailApprovalLinkController(service))];
}

/**
 * The hosted trial (REQ-486), only with RELAY_HOSTED_DEMO on: the open /demo api, which takes a
 * visitor token and nothing else.
 */
function demoRoutesFor(
  w: Wiring,
  hooks: UnitOfWorkHooks,
  deps: {
    readonly on: boolean;
    readonly triggers: TriggerService;
    readonly approvals: ApprovalService;
    readonly recovery: RecoveryService | null;
    readonly addons: AddonController | undefined;
  },
): RouteRegistrar[] {
  if (!deps.on) return [];
  if (w.demo == null) {
    throw new Error('RELAY_HOSTED_DEMO is on but the api was wired without its demo settings');
  }
  const service = createDemoService({
    uow: createUnitOfWork(
      w.db,
      (ex) => ({
        demo: createDemoRepository(ex, currentScope()),
        workflows: createWorkflowRepository(ex, currentScope()),
      }),
      hooks,
    ),
    triggers: deps.triggers,
    // With the recovery repository, as the platform's run reads have, so a recovered child's
    // carried steps read back (REQ-585); the trial runs only under production.
    runs: createRunService({
      uow: createUnitOfWork(
        w.db,
        (ex) => ({
          ...createRepositories(ex, currentScope()),
          recovery: createRecoveryRepository(ex, currentScope()),
        }),
        hooks,
      ),
      pageKey: toRunPageKey,
    }),
    approvals: deps.approvals,
    recovery: deps.recovery,
    settings: w.demo,
  });
  return [
    demoRoutes(createDemoController(service), {
      recovery: deps.recovery !== null,
      ...(deps.addons === undefined ? {} : { addons: deps.addons }),
    }),
  ];
}

/**
 * Slack approvals (REQ-461), only with RELAY_SLACK_APPROVALS on: a signed-in user's links, and
 * the public interactions endpoint Slack signs.
 */
function slackRoutesFor(
  w: Wiring,
  hooks: UnitOfWorkHooks,
  deps: {
    readonly on: boolean;
    readonly approvals: ApprovalService;
    readonly access: AccessResolver;
    readonly mustEnrolTotp?: (userId: string, role: WorkspaceRole) => Promise<boolean>;
  },
): { readonly platform: RouteRegistrar[]; readonly open: RouteRegistrar[] } {
  if (!deps.on) return { platform: [], open: [] };
  if (w.slack === undefined) {
    throw new Error('RELAY_SLACK_APPROVALS is on but the api was wired without its Slack settings');
  }
  const links = createSlackLinkService({
    uow: createUnitOfWork(
      w.db,
      (ex) => ({
        slackLinks: createSlackLinkRepository(ex, currentScope()),
        audit: createAuditRepository(ex, currentScope()),
      }),
      hooks,
    ),
  });
  const service = createSlackInteractionService({
    uow: createUnitOfWork(
      w.db,
      (ex) => ({
        slackLinks: createSlackLinkRepository(ex, currentScope()),
        approvals: createApprovalRepository(ex, currentScope()),
      }),
      hooks,
    ),
    links,
    approvals: deps.approvals,
    access: deps.access,
    publicUrl: w.slack.publicUrl,
    ...(deps.mustEnrolTotp === undefined ? {} : { mustEnrolTotp: deps.mustEnrolTotp }),
  });
  const runLookup = createTenantLookupRepository(w.db);
  return {
    platform: [slackLinkRoutes(createSlackLinkController(links))],
    open: [
      slackInteractionRoutes({
        // Multi mode (REQ-713 part two): a press acts in its run's workspace.
        controller: createSlackInteractionController(
          tenancyMode() === 'multi'
            ? {
                press: inWorkspaceOf(
                  ([c]) => runLookup.workspaceOfRun(c.runId),
                  (c: SlackClick, log: Logger) => service.press(c, log),
                ),
              }
            : service,
        ),
        signingSecret: w.slack.signingSecret,
        respond: w.slack.respond ?? createSlackResponder(createSsrfGuardedAgent({ allow: [] })),
      }),
    ],
  };
}

/**
 * The webhook endpoint routes (REQ-237), only with RELAY_WEBHOOKS on. The flag is forced off
 * under graded, and the config refuses it without RELAY_SECRETS, since each endpoint's signing
 * secret is sealed under the workspace data key.
 */
function webhookEndpointRoutesFor(
  w: Wiring,
  hooks: UnitOfWorkHooks,
  on: boolean,
  jobs: {
    readonly spendAnomalies: boolean;
    readonly spendDigests: boolean;
    readonly aiDrift: boolean;
  },
): RouteRegistrar[] {
  if (!on) return [];
  if (w.secretCipher === undefined) {
    throw new Error('RELAY_WEBHOOKS is on but the api was wired without a secret cipher');
  }
  const service = createWebhookService({
    uow: createUnitOfWork(
      w.db,
      (ex) => ({
        webhooks: createWebhookRepository(ex, currentScope()),
        secrets: createSecretRepository(ex, currentScope()),
        audit: createAuditRepository(ex, currentScope()),
        teamsConversations: createTeamsConversationRepository(ex, currentScope()),
      }),
      hooks,
    ),
    cipher: w.secretCipher,
    workspaceId: currentWorkspaceId,
    teamsBot: w.teams !== undefined,
    spendAnomalies: jobs.spendAnomalies,
    spendDigests: jobs.spendDigests,
    aiDrift: jobs.aiDrift,
  });
  return [webhookEndpointRoutes(createWebhookController(service))];
}

/** `GET /events` (REQ-235 part two), only under production with RELAY_EVENT_STREAM on. */
function eventRoutesFor(w: Wiring, uow: UnitOfWork<Repositories>, on: boolean): RouteRegistrar[] {
  if (!on) return [];
  const tuning = { ...DEFAULT_EVENT_STREAM, ...w.eventStream };
  const postgres = createPostgresEventBus(w.db, uow);
  const streams = createEventStreams({
    ...(w.fanOutEvents === undefined ? postgres : w.fanOutEvents(postgres)),
    ...tuning,
    log: w.logger,
  });
  return [
    eventRoutes(createEventController(streams), { defaultWorkspaceId: DEFAULT_SCOPE.workspaceId }),
  ];
}

/**
 * Registers route groups in one encapsulated scope with `hook` on onRequest, so the hook applies
 * to them alone and their route files stay as they are. Nested in the public scope, so the docs
 * plugin's onRoute still sees every route.
 */
function withSessionLimit(
  hook: ReturnType<typeof sessionCookieRateLimit>,
  registrars: readonly RouteRegistrar[],
): RouteRegistrar {
  return (app) => {
    void app.register((scope: RelayFastify, _opts, done) => {
      scope.addHook('onRequest', hook);
      for (const register of registrars) register(scope);
      done();
    });
  };
}

/**
 * As withSessionLimit for groups that add their routes straight onto the scope they are given:
 * the hook goes on each route as it is added, since a nested plugin would move those routes in
 * the production OpenAPI document. Routes added after this registrar returns are untouched.
 */
function withSessionLimitOnRoutes(
  hook: ReturnType<typeof sessionCookieRateLimit>,
  registrars: readonly RouteRegistrar[],
): RouteRegistrar {
  return (app) => {
    let adding = true;
    app.addHook('onRoute', (route) => {
      if (adding) route.onRequest = [hook, ...[route.onRequest ?? []].flat()];
    });
    for (const register of registrars) register(app);
    adding = false;
  };
}

function rateLimitBucketsFor(w: Wiring): RateLimitBuckets {
  const postgres = mapDatabaseFailures(createRateLimitRepository(w.db));
  if (w.redisRateLimitBuckets === undefined) return postgres;
  return failoverBuckets(w.redisRateLimitBuckets, postgres, {
    onFallback: (err) => {
      w.logger.warn({ err }, 'rate limit check fell back to Postgres: Redis did not answer');
      w.metrics?.adapterFallback('rate_limit');
    },
  });
}

/** Wraps each method so a database failure surfaces as the api's 503, not a bare 500. */
function guardDatabase<T extends object>(target: T, message: string): T {
  return new Proxy(target, {
    get(obj, key, receiver): unknown {
      const value: unknown = Reflect.get(obj, key, receiver);
      if (typeof value !== 'function') return value;
      return async (...args: unknown[]): Promise<unknown> => {
        try {
          return await Reflect.apply(value, obj, args);
        } catch (err) {
          if (isDatabaseFailure(err)) throw new DatabaseFailureError(message, { cause: err });
          throw err;
        }
      };
    },
  });
}

const sha256 = (token: string): Buffer => createHash('sha256').update(token).digest();

/**
 * Multi mode (REQ-713 part two): an invitation's token names its workspace. The person accepting
 * isn't a member yet, so the route can't take the workspace from their session.
 */
function inboundInvites(service: MembersService, db: Kysely<Database>): MembersService {
  if (tenancyMode() !== 'multi') return service;
  const lookup = createTenantLookupRepository(db);
  return {
    ...service,
    accept: inWorkspaceOf(
      ([, token]) => lookup.workspaceOfInvite(sha256(token)),
      (session: string, token: string, trail: AuthTrail) => service.accept(session, token, trail),
      // A token found in no workspace, or in two, names neither: refuse it rather than guess.
      () => fail('not_found', 'Invitation is invalid or expired'),
    ),
  };
}

type SignupCaptcha = NonNullable<SignupGuardDeps['captcha']>;
