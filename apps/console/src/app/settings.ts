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

const LEGACY_SETTINGS_PAGES = {
  members: 'Members and roles',
  'api-keys': 'API keys',
  secrets: 'Secrets',
  'inbound-webhooks': 'Inbound webhooks',
  'outbound-webhooks': 'Outbound webhooks',
  schedules: 'Schedules',
  appearance: 'Appearance',
} as const;

export const SETTINGS_PAGES = {
  ...LEGACY_SETTINGS_PAGES,
  admin: 'Admin',
  data: 'Data and retention',
  limits: 'Runtime limits',
  system: 'System',
  features: 'Features',
} as const;

export type SettingsPageId = keyof typeof SETTINGS_PAGES;

export type AdminSectionId = Exclude<SettingsPageId, 'appearance' | 'admin'>;

export function isLegacySettingsPage(
  value: string | undefined,
): value is keyof typeof LEGACY_SETTINGS_PAGES {
  return value !== undefined && Object.hasOwn(LEGACY_SETTINGS_PAGES, value);
}

export function isAdminSection(value: string | undefined): value is AdminSectionId {
  return (
    value === 'data' ||
    value === 'limits' ||
    value === 'system' ||
    value === 'features' ||
    (isLegacySettingsPage(value) && value !== 'appearance')
  );
}

export const APPEARANCE = {
  theme: { system: 'System', light: 'Light', dark: 'Dark' },
  motion: { system: 'System', reduced: 'Reduced', full: 'Full' },
  view: { developer: 'Developer', simple: 'Simple' },
} as const;

export type Preference = keyof typeof APPEARANCE;
const DEFAULTS = { theme: 'system', motion: 'system', view: 'developer' } as const;

export function readPreference(name: Preference): string {
  try {
    const value = window.localStorage.getItem(`relay.appearance.${name}`);
    if (value !== null && Object.hasOwn(APPEARANCE[name], value)) return value;
  } catch {
    // Storage may be unavailable in a restricted browser.
  }
  return DEFAULTS[name];
}

export function applyPreference(name: Preference, value: string): void {
  document.documentElement.dataset[name] = value;
}

export function savePreference(name: Preference, value: string): void {
  if (!Object.hasOwn(APPEARANCE[name], value)) return;
  applyPreference(name, value);
  try {
    window.localStorage.setItem(`relay.appearance.${name}`, value);
  } catch {
    // Apply the choice for this visit even when the browser blocks storage.
  }
}
