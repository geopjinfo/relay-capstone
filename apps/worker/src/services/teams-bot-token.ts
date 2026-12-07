/** What the Entra token endpoint gave: the token and how long it lives. */
export interface BotToken {
  readonly accessToken: string;
  readonly expiresInSeconds: number;
}

export interface TeamsBotTokenDeps {
  /** The client-credentials call; the clients' fetchClientCredentialsToken in production. */
  readonly fetchToken: (signal: AbortSignal) => Promise<BotToken>;
  readonly timeoutMs: number;
  readonly now?: () => number;
}

export interface TeamsBotTokens {
  /** A token with at least 5 minutes left, fetched once for every caller waiting on it. */
  get(): Promise<string>;
  /** The Connector refused this token: the next send fetches a new one. */
  drop(token: string): void;
}

/** Fetch again this long before the token ends, so a send never carries one that lapses mid-call. */
const EARLY_MS = 5 * 60 * 1_000;

/**
 * The Teams bot's app token for the Bot Connector (REQ-462 part two, D-1356). It is one token for
 * the whole bot, not per workspace or conversation, so each worker keeps it in memory; an hour's
 * token costs one call per worker. Never logged.
 */
export function createTeamsBotTokens(deps: TeamsBotTokenDeps): TeamsBotTokens {
  const now = deps.now ?? Date.now;
  let cached: { token: string; until: number } | null = null;
  let inFlight: Promise<string> | null = null;

  return {
    async get() {
      if (cached !== null && now() < cached.until - EARLY_MS) return cached.token;
      inFlight ??= (async () => {
        try {
          const issued = await deps.fetchToken(AbortSignal.timeout(deps.timeoutMs));
          cached = { token: issued.accessToken, until: now() + issued.expiresInSeconds * 1_000 };
          return issued.accessToken;
        } finally {
          inFlight = null;
        }
      })();
      return inFlight;
    },
    drop(token) {
      if (cached?.token === token) cached = null;
    },
  };
}

/** The bot's token endpoint: a single-tenant bot asks its own tenant, as Entra requires. */
export const teamsTokenUrl = (tenantId: string): string =>
  `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`;

/** What the bot asks for: the Bot Connector, and nothing else. */
export const BOT_CONNECTOR_SCOPE = 'https://api.botframework.com/.default';
