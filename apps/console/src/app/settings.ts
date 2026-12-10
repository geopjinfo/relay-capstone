import type { QueryClient } from '@tanstack/react-query';

export const API_KEY_CREATION = { mutationKey: ['api-keys', 'create'] } as const;

export function confirmLeavingDuringKeyCreation(cache: QueryClient): boolean {
  return (
    cache.isMutating(API_KEY_CREATION) === 0 ||
    window.confirm(
      'An API key is still being created. If you leave now, it may become active without you seeing its full value. Leave anyway?',
    )
  );
}

export const WEBHOOK_SECRET_ISSUANCE = { mutationKey: ['webhooks', 'issue-secret'] } as const;

export function confirmLeavingDuringWebhookIssuance(cache: QueryClient): boolean {
  return (
    cache.isMutating(WEBHOOK_SECRET_ISSUANCE) === 0 ||
    window.confirm(
      'A signing secret is still being issued. If you leave now, it may become active before you can copy it. Leave anyway?',
    )
  );
}

export const TEMPLATE_DRAFT_CREATION = { mutationKey: ['templates', 'instantiate'] } as const;

export function confirmLeavingDuringDraftCreation(cache: QueryClient): boolean {
  return (
    cache.isMutating(TEMPLATE_DRAFT_CREATION) === 0 ||
    window.confirm(
      'The draft is still being created. If you leave now, it may be made without you seeing its webhook secret. Leave anyway?',
    )
  );
}

const LEGACY_SETTINGS_PAGES = {
  members: 'Members and roles',
  'api-keys': 'API keys',
  secrets: 'Secrets',
  'inbound-webhooks': 'Inbound webhooks',
  'outbound-webhooks': 'Outbound webhooks',
  schedules: 'Schedules',
  appearance: 'Appearance',
  account: 'Account',
} as const;

export const SETTINGS_PAGES = {
  ...LEGACY_SETTINGS_PAGES,
  admin: 'Admin',
  organization: 'Organization',
  projects: 'Projects',
  data: 'Data and retention',
  limits: 'Runtime limits',
  security: 'Security',
  system: 'System',
  features: 'Features',
  ai: 'AI providers and budgets',
  usage: 'Usage and limits',
  billing: 'Plan and billing',
  'org-members': 'Organization members',
  workspaces: 'Workspaces',
  access: 'Sign-in and access',
  sso: 'Single sign-on',
  'support-access': 'Support access',
  'org-audit': 'Org audit',
} as const;

export type SettingsPageId = keyof typeof SETTINGS_PAGES;

export type AdminSectionId = Exclude<SettingsPageId, 'appearance' | 'account' | 'admin'>;

export function isLegacySettingsPage(
  value: string | undefined,
): value is keyof typeof LEGACY_SETTINGS_PAGES {
  return value !== undefined && Object.hasOwn(LEGACY_SETTINGS_PAGES, value);
}

export function isAdminSection(value: string | undefined): value is AdminSectionId {
  return (
    value === 'projects' ||
    value === 'organization' ||
    value === 'data' ||
    value === 'limits' ||
    value === 'security' ||
    value === 'system' ||
    value === 'features' ||
    value === 'ai' ||
    value === 'usage' ||
    value === 'billing' ||
    value === 'org-members' ||
    value === 'workspaces' ||
    value === 'access' ||
    value === 'sso' ||
    value === 'support-access' ||
    value === 'org-audit' ||
    (isLegacySettingsPage(value) && value !== 'appearance' && value !== 'account')
  );
}

export const APPEARANCE = {
  theme: { system: 'System', light: 'Light', dark: 'Dark' },
  contrast: { system: 'System', more: 'More' },
  motion: { system: 'System', reduced: 'Reduced', full: 'Full' },
  view: { developer: 'Developer', simple: 'Simple' },
} as const;

export type Preference = keyof typeof APPEARANCE;
const PREFERENCES: readonly Preference[] = ['theme', 'contrast', 'motion', 'view'];
// Mutable for the view only: a signed-in member's role picks its default (REQ-359).
const DEFAULTS: Record<Preference, string> = {
  theme: 'system',
  contrast: 'system',
  motion: 'system',
  view: 'developer',
};

const storageKey = (name: Preference): string => `relay.appearance.${name}`;

const valid = (name: Preference, value: string | null): value is string =>
  value !== null && Object.hasOwn(APPEARANCE[name], value);

function savedPreference(name: Preference): string | null {
  try {
    const value = window.localStorage.getItem(storageKey(name));
    if (valid(name, value)) return value;
  } catch {
    // Storage may be unavailable in a restricted browser.
  }
  return null;
}

export function readPreference(name: Preference): string {
  return savedPreference(name) ?? DEFAULTS[name];
}

/**
 * The view to use when this browser has no saved choice (REQ-359). It applies at once unless a
 * choice is saved, and is never saved itself, so a later role change still moves it.
 */
export function setDefaultView(view: 'simple' | 'developer'): void {
  DEFAULTS.view = view;
  if (savedPreference('view') === null) applyPreference('view', view);
}

/**
 * Puts the saved choices on `<html>`. main.tsx calls it before React renders anything, so a
 * "Reduced" motion choice is in place before the first spinner or transition can start.
 */
export function applyStoredPreferences(): void {
  for (const name of PREFERENCES) applyPreference(name, readPreference(name));
}

/**
 * Follows a choice made in another tab of this console. The `storage` event only fires in the
 * other tabs, so the tab that saved it has already applied it. Returns the unsubscribe.
 */
export function followPreferencesFromOtherTabs(target: Window): () => void {
  const onStorage = (event: StorageEvent): void => {
    // A null key means the other tab cleared all storage, so every choice goes back to default.
    for (const name of PREFERENCES) {
      if (event.key !== null && event.key !== storageKey(name)) continue;
      applyPreference(name, valid(name, event.newValue) ? event.newValue : DEFAULTS[name]);
    }
  };
  target.addEventListener('storage', onStorage);
  return () => {
    target.removeEventListener('storage', onStorage);
  };
}

const listeners = new Set<(name: Preference) => void>();

/** Hears every choice put on `<html>`: from Appearance, the view shortcut or another tab. */
export function subscribePreferences(listener: (name: Preference) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function applyPreference(name: Preference, value: string): void {
  document.documentElement.dataset[name] = value;
  for (const listener of listeners) listener(name);
}

export function savePreference(name: Preference, value: string): void {
  if (!valid(name, value)) return;
  applyPreference(name, value);
  try {
    window.localStorage.setItem(storageKey(name), value);
  } catch {
    // Apply the choice for this visit even when the browser blocks storage.
  }
}
