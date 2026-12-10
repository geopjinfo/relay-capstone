import { createContext, useContext, type JSX, type ReactNode } from 'react';
import type { ApiClient } from './api-fetch.js';
import type { VisitorStore } from './demo-visitor-store.js';
import type { SessionStore } from './session-store.js';
import type { TokenStore } from './token-store.js';
import type { WorkspaceStore } from './workspace-store.js';

export interface ApiServices {
  client: ApiClient;
  tokens: TokenStore;
  /** Cookie sign-in (REQ-211); App makes its own when absent, as most tests leave it. */
  sessions?: SessionStore;
  /**
   * The hosted trial's client and visitor token (REQ-486), apart from the platform's, for
   * `#/try`; without it that page says the trial isn't available.
   */
  demo?: { client: ApiClient; visitors: VisitorStore };
  /** The tab's chosen workspace (REQ-731); without it the switcher only lists. */
  workspace?: WorkspaceStore;
}

const ApiContext = createContext<ApiServices | null>(null);

export function ApiProvider(props: { services: ApiServices; children: ReactNode }): JSX.Element {
  return <ApiContext.Provider value={props.services}>{props.children}</ApiContext.Provider>;
}

export function useApi(): ApiServices {
  const services = useContext(ApiContext);
  if (services === null) throw new Error('useApi needs an ApiProvider above it');
  return services;
}
