import type { Connection, ConnectionConsentStart, ErrorBody } from '@relay/contract';
import type { AuditSource } from '../lib/audit-source.js';
import {
  clearedConsentFlowCookie,
  consentFlowCookie,
  consentFlowFrom,
} from '../lib/oauth-consent-flow.js';
import type { Logger } from '../observability/logger.js';
import type {
  ConnectionConsentService,
  ConsentCallback,
  ConsentOutcome,
} from '../services/connection-consent-service.js';
import type { ConnectionService } from '../services/connection-service.js';
import { toWire } from './connection-wire.js';
import { SUCCESS_STATUS, toErrorResult, type HttpResult } from './http-result.js';

export interface ConnectionConsentController {
  start(name: string, log: Logger): Promise<HttpResult<ConnectionConsentStart | ErrorBody>>;
  callback(
    query: ConsentCallback,
    cookieHeader: string | undefined,
    userId: string,
    log: Logger,
    source: AuditSource,
  ): Promise<HttpResult<null>>;
  disconnect(
    name: string,
    log: Logger,
    source: AuditSource,
  ): Promise<HttpResult<Connection | ErrorBody>>;
}

/** Where the browser lands after the provider: the console's Integrations page (REQ-476). */
export const CONSENT_RETURN_PATH = '/console/#/integrations';
const NO_STORE = { 'cache-control': 'no-store' };

/**
 * The browser side of OAuth2 consent (REQ-466 part two, D-1345). Start answers JSON with the
 * provider's address and sets the flow cookie, so the console decides when to navigate; the
 * callback always redirects to the console and clears the cookie, so a refused callback can't
 * be replayed with the same state.
 */
export function createConnectionConsentController(
  consent: ConnectionConsentService,
  connections: Pick<ConnectionService, 'get'>,
  /** RELAY_PUBLIC_URL, so a deployment under a path prefix lands on its own console. */
  publicUrl: string | null,
  now: () => number = Date.now,
): ConnectionConsentController {
  return {
    async start(name, log) {
      const res = await consent.start(name);
      if (!res.ok) return toErrorResult(res.error);
      log.info(
        { connection_name: name, connection_version: res.value.flow.version },
        'connection consent started',
      );
      return {
        status: SUCCESS_STATUS.startConsent,
        body: { authorize_url: res.value.authorizeUrl },
        headers: { ...NO_STORE, 'set-cookie': [consentFlowCookie(res.value.flow, now())] },
      };
    },

    async callback(query, cookieHeader, userId, log, source) {
      const flow = consentFlowFrom(cookieHeader, now());
      let res: ConsentOutcome;
      try {
        res = await consent.finish(query, flow, userId, source);
      } catch (err) {
        // Still a redirect that clears the cookie: a browser left on a JSON 500 page keeps a
        // flow it could replay, and the person never learns what happened.
        log.error({ err, connection_name: flow?.name ?? null }, 'connection consent failed');
        res = {
          ok: false,
          name: flow?.name ?? null,
          reason: 'consent_unavailable',
          detail: 'unexpected error',
        };
      }
      const name = res.name === null ? '' : `connection=${encodeURIComponent(res.name)}&`;
      if (res.ok) {
        log.info({ connection_name: res.name }, 'connection consented');
      } else {
        // The reason and the check that failed; never the code, a token or the state.
        log.info(
          { connection_name: res.name, reason: res.reason, detail: res.detail },
          'connection consent refused',
        );
      }
      return {
        status: SUCCESS_STATUS.consentCallback,
        body: null,
        headers: {
          ...NO_STORE,
          location: `${publicUrl ?? ''}${CONSENT_RETURN_PATH}?${name}consent=${res.ok ? 'granted' : res.reason}`,
          'set-cookie': [clearedConsentFlowCookie()],
        },
      };
    },

    async disconnect(name, log, source) {
      const res = await consent.disconnect(name, source);
      if (!res.ok) return toErrorResult(res.error);
      if (res.value.disconnected) log.info({ connection_name: name }, 'connection disconnected');
      const after = await connections.get(name);
      if (!after.ok) return toErrorResult(after.error);
      return { status: SUCCESS_STATUS.disconnectConnection, body: toWire(after.value) };
    },
  };
}
