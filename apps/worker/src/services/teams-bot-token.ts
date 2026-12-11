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
  /**
   * The cached token, or a fresh one fetched once for every caller waiting on it. A token is
   * kept until 5 minutes before it ends, or for half its life when it lives under 10 minutes,
   * so a short-lived one can come back with less than 5 minutes left. The shared fetch runs
   * under the signal of the caller that started it: a later caller's signal doesn't cancel it,
   * and that first caller's abort fails every caller waiting on it.
   */
  get(signal?: AbortSignal): Promise<string>;
  /** The Connector refused this token: the next send fetches a new one. */
  drop(token: string): void;
}

/** Fetch again this long before the token ends, so a send never carries one that lapses mid-call. */
const EARLY_MS = 5 * 60 * 1_000;

/**
 * The Teams bot's app token for the Bot Connector (REQ-462 part two, D-1356). It is one token for
 * the whole bot, not per workspace or conversation, so each worker keeps it in memory; an hour's
 * token costs one call per worker. Never logged. At most one fetch is in flight, shared by every
 * caller and run under the first caller's signal; the sender passes the worker's shutdown
 * signal on every call, so in practice all callers share one signal.
 */
export function createTeamsBotTokens(deps: TeamsBotTokenDeps): TeamsBotTokens {
  const now = deps.now ?? Date.now;
  let cached: { token: string; until: number } | null = null;
  let inFlight: Promise<string> | null = null;

  return {
    async get(signal) {
      if (cached !== null && now() < cached.until) return cached.token;
      if (inFlight === null) {
        const timeout = AbortSignal.timeout(deps.timeoutMs);
        // Cleared on the outer promise, so even a fetch that throws at once can't stick.
        const p = Promise.resolve()
          .then(() =>
            deps.fetchToken(signal === undefined ? timeout : AbortSignal.any([signal, timeout])),
          )
          .then((issued) => {
            const life = issued.expiresInSeconds * 1_000;
            // Kept until 5 minutes before the end, or half its life for a token shorter than 10.
            cached = {
              token: issued.accessToken,
              until: now() + Math.max(life - EARLY_MS, life / 2),
            };
            return issued.accessToken;
          })
          .finally(() => {
            if (inFlight === p) inFlight = null;
          });
        inFlight = p;
      }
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
