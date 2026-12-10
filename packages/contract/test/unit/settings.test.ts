import { describe, expect, it } from 'vitest';
import {
  LimitsList,
  pickByProvider,
  resolveSetting,
  RUNTIME_SETTINGS,
  SETTING_LEVELS,
  type SettingInheritance,
} from '../../src/settings.js';
import { SettingHistoryEntry } from '../../src/settings-history.js';
import { AUDIT_ACTOR_TYPES } from '../../src/audit.js';

const overridable: SettingInheritance = {
  default: 10,
  levels: SETTING_LEVELS,
  workspace_override: true,
};
const locked: SettingInheritance = { ...overridable, workspace_override: false };

describe('settings inheritance', () => {
  it('REQ-450: every runtime setting declares its levels and whether a workspace may override', () => {
    for (const def of Object.values(RUNTIME_SETTINGS)) {
      expect(def.levels.length).toBeGreaterThan(0);
      expect(def.levels.every((level) => SETTING_LEVELS.includes(level))).toBe(true);
      expect(typeof def.workspace_override).toBe('boolean');
    }
    expect(RUNTIME_SETTINGS.hook_ip.workspace_override).toBe(false);
    expect(RUNTIME_SETTINGS.api_key.workspace_override).toBe(true);
  });

  it('REQ-450: env beats every level, then workspace over org where allowed, then the default', () => {
    expect(resolveSetting(overridable, { env: 1, org: 2, workspace: 3 })).toEqual({
      value: 1,
      source: 'env',
    });
    expect(resolveSetting(overridable, { org: 2, workspace: 3 })).toEqual({
      value: 3,
      source: 'workspace',
    });
    expect(resolveSetting(overridable, { org: 2 })).toEqual({ value: 2, source: 'org' });
    expect(resolveSetting(overridable, {})).toEqual({ value: 10, source: 'default' });
  });

  it('REQ-450: an org value binds a setting a workspace may not override, which only fills in', () => {
    expect(resolveSetting(locked, { org: 2, workspace: 3 })).toEqual({ value: 2, source: 'org' });
    expect(resolveSetting(locked, { workspace: 3 })).toEqual({ value: 3, source: 'workspace' });
  });

  it('REQ-450: a value at a level the setting does not declare is ignored', () => {
    const orgOnly = { ...overridable, levels: ['org'] as const };
    expect(resolveSetting(orgOnly, { workspace: 3 })).toEqual({ value: 10, source: 'default' });
    const workspaceOnly = { ...overridable, levels: ['workspace'] as const };
    expect(resolveSetting(workspaceOnly, { org: 2 })).toEqual({ value: 10, source: 'default' });
  });

  it('REQ-450: a workspace connection replaces the org connection of the same provider', () => {
    const picked = pickByProvider([
      { name: 'org-openai', provider: 'openai', level: 'org' },
      { name: 'org-mistral', provider: 'mistral', level: 'org' },
      { name: 'ws-openai', provider: 'openai', level: 'workspace' },
      { name: 'ws-openai-2', provider: 'openai', level: 'workspace' },
      { name: 'org-openai-2', provider: 'openai', level: 'org' },
    ] as const);
    expect(Object.fromEntries([...picked].map(([provider, c]) => [provider, c.name]))).toEqual({
      openai: 'ws-openai',
      mistral: 'org-mistral',
    });
  });
});

it('REQ-444: history names the same actor types the audit trail records', () => {
  expect(SettingHistoryEntry.shape.actor_type.options).toEqual([...AUDIT_ACTOR_TYPES]);
});

it('REQ-787: the limits list takes the session limit and the org request limits as optional fields', () => {
  expect(LimitsList.safeParse({ limits: [] }).success).toBe(true);
  const full = {
    limits: [],
    session: { value: 1200, unit: 'requests', env: 'RELAY_RATE_SESSION' },
    org: { requests_per_window: 6000, api_key_requests_per_window: 600 },
  };
  expect(LimitsList.parse(full)).toEqual(full);
  for (const bad of [
    { ...full, session: { ...full.session, value: 0 } },
    { ...full, session: { ...full.session, env: 'RELAY_RATE_API_KEY' } },
    { ...full, org: { ...full.org, requests_per_window: 1.5 } },
  ]) {
    expect(LimitsList.safeParse(bad).success).toBe(false);
  }
});
