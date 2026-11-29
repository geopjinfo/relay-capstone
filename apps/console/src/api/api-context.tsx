import { createContext, useContext, type JSX, type ReactNode } from 'react';
import type { ApiClient } from './api-fetch.js';
import type { SessionStore } from './session-store.js';
import type { TokenStore } from './token-store.js';

export interface ApiServices {
  client: ApiClient;
  tokens: TokenStore;
  /** Cookie sign-in (REQ-211); App makes its own when absent, as most tests leave it. */
  sessions?: SessionStore;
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
