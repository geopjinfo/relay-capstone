// The public API. Repositories and clients are exported here as they land.
export {
  DEADLINE_HEADER,
  OpenAiCompatibleProvider,
  REASONING_EFFORTS,
  type OpenAiCompatibleConfig,
  type ReasoningEffort,
} from './ai/openai-compatible-provider.js';
export {
  createOpenAiEmbedder,
  EMBED_BATCH,
  type OpenAiEmbedderConfig,
} from './ai/openai-embedder.js';
export {
  EMBEDDINGS_ENV_SHAPE,
  embedderFor,
  embeddingsSettings,
  type EmbeddingsEnv,
  type EmbeddingsRawEnv,
} from './ai/embeddings-env.js';
export {
  parseRecordings,
  RECORDED_META,
  RecordedAiProvider,
  recordingAiProvider,
  recordingKey,
  recordingLine,
  RecordingsError,
  type Recording,
} from './ai/recorded-provider.js';
export { loadRecordedProvider, openRecordingFile } from './ai/recordings-file.js';
export {
  callListedMcpTool,
  callMcpTool,
  listMcpTools,
  MCP_LIST_MAX,
  type McpCallOptions,
  type McpServer,
  type McpToolInfo,
  type McpToolResult,
} from './mcp/mcp-client.js';
export { ResendTransport, type ResendTransportConfig } from './email/resend-transport.js';
export {
  exchangeAuthorizationCode,
  fetchClientCredentialsToken,
  oauthErrorOf,
  refreshAccessToken,
  type ClientCredentialsConfig,
  type IssuedToken,
  type TokenCallOptions,
} from './oauth/client-credentials.js';
export {
  GITHUB_ISSUER,
  GitHubSignInRefusedError,
  githubAuthorizeUrl,
  githubFinish,
  type GitHubAccount,
  type GitHubSignInSettings,
} from './oauth/github-sign-in.js';
export {
  smtpFailure,
  SmtpTransport,
  type SmtpConnection,
  type SmtpMail,
  type SmtpMailer,
  type SmtpTransportConfig,
} from './email/smtp-transport.js';
export {
  createTurnstileVerifier,
  TURNSTILE_VERIFY_URL,
  type TurnstileConfig,
  type TurnstileVerdict,
  type TurnstileVerifier,
} from './captcha/turnstile.js';
export {
  exchange,
  fetchText,
  type FetchTextResponse,
  type ExchangeOptions,
  type ExchangeRequest,
  type ExchangeResponse,
} from './http/exchange.js';
export {
  HttpSideEffectClient,
  type HttpSideEffectClientConfig,
} from './http/side-effect-client.js';
export {
  createGuardedFetch,
  GuardedFetchError,
  type GuardedFetchInit,
} from './http/guarded-fetch.js';
export {
  allowKey,
  createOrgEgressDispatcher,
  createSsrfGuardedAgent,
  DestinationBlockedError,
  embeddedV4Address,
  isBlockedAddress,
  isMetadataAddress,
  parseDenyEntry,
  type DenyEntry,
  type OrgEgressOptions,
  type SsrfGuardOptions,
} from './http/ssrf-guard.js';
export { sign, signedHeaders, signingKey } from './webhooks/standard-webhooks.js';
export { newToken, newWebhookSecret, pkceChallenge } from './secrets/tokens.js';
export {
  APPROVAL_LINK_MAX_CHARS,
  APPROVAL_LINK_MAX_SECONDS,
  signApprovalLink,
  verifyApprovalLink,
  type ApprovalLinkCheck,
  type ApprovalLinkClaims,
} from './approval-link.js';
export {
  createLocalKeyWrapper,
  dataKeyAad,
  KeyUnavailableError,
  kekId,
  type KeyWrapper,
  newDataKey,
  open,
  seal,
  SealOpenError,
  secretAad,
  createLocalKekSealer,
  type KekSealer,
  type SealedUnderKek,
  totpAad,
} from './secrets/envelope.js';
export {
  decodeKek,
  type KekConfigResult,
  type KekSource,
  loadLocalKeks,
  loadOrgKeks,
  type LocalKeks,
  type OrgKekConfigResult,
  type OrgKeks,
} from './secrets/kek-config.js';
export { createLocalSecretCipher, createSecretCipher } from './secrets/cipher.js';
export { resolveSecretFiles, type SecretFilesResult } from './secrets/secret-files.js';
export {
  DEFAULT_OTLP_ENDPOINT,
  OTEL_SAMPLERS,
  OTLP_ENV_SHAPE,
  otelTarget,
  otlpExportConfig,
  otlpIssues,
  type OtelSampler,
  type OtlpEnv,
  type OtlpExport,
} from './telemetry/otlp-env.js';
export { DATADOG_SITES, OTLP_PRESETS, type OtlpPreset } from './telemetry/otlp-presets.js';
export {
  createErrorReporter,
  errorReportingConfig,
  REPORTED_TAGS,
  reportFromLog,
  SENTRY_ENV_SHAPE,
  sentryIssues,
  type ErrorReport,
  type ErrorReporter,
  type ErrorReportingConfig,
} from './telemetry/error-reporter.js';
export {
  DATA_REGIONS,
  DataControls,
  DataRegion,
  ProviderAllowlist,
  ProviderConnection,
  ProviderConnectionEnabled,
  ProviderConnectionHealth,
  ProviderConnectionHealthList,
  ProviderConnectionInput,
  ProviderConnectionList,
  ProviderConnectionParams,
  ProviderConnectionSelector,
  ProviderConnectionTest,
  ProviderKey,
  ProviderKeyInput,
  ProviderKeyList,
  ProviderModel,
  ProviderModelList,
  ProviderKeyParams,
} from './provider-connections.js';
export {
  ROUTE_MAX_STEPS,
  ROUTE_MAX_STEP_TIMEOUT_MS,
  ROUTE_MIN_STEP_TIMEOUT_MS,
  RouteAlias,
  RouteChange,
  RouteHistory,
  RouteInput,
  RouteList,
  RouteParams,
  RouteRequires,
  RouteRetire,
  RouteStep,
  RouteStepChange,
  RouteTestResult,
  ROUTE_TEST_ANSWER_CHARS,
  RouteCompleteRequest,
  RouteCompleteResult,
  ROUTE_COMPLETE_MAX_CHARS,
  ROUTE_COMPLETE_MAX_MESSAGES,
  ROUTE_COMPLETE_MAX_TOKENS,
  RouteVersion,
} from './provider-routes.js';
export {
  createStripeClient,
  STRIPE_API_VERSION,
  StripeError,
  type CheckoutRequest,
  type MeterEvent,
  type PriceChange,
  type PriceChangePreview,
  type StripeClient,
  type StripeClientConfig,
  type StripePrice,
  type StripeSubscription,
} from './billing/stripe-client.js';
