import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { RuntimeSettingKey, SettingWrite, WorkspaceSetting } from '@relay/contract/settings';
import type { SettingHistoryEntry } from '@relay/contract/settings-history';
import { useApi } from '../api/api-context.js';
import { ApiError } from '../api/api-fetch.js';
import { listRuntimeSettings, updateRuntimeSetting } from '../api/runtime-settings.js';
import {
  getSettingHistory,
  rollbackAllSettings,
  rollbackSetting,
} from '../api/settings-history.js';
import { queryKeys } from './query-keys.js';

export type RollbackOutcome =
  | { readonly kind: 'done'; readonly message: string }
  | { readonly kind: 'conflict' }
  | { readonly kind: 'refused'; readonly message: string };

export type RollbackAction =
  | { readonly kind: 'one'; readonly entry: SettingHistoryEntry }
  | { readonly kind: 'all'; readonly entry: SettingHistoryEntry };

// The settings page holds its own saves while a rollback is in flight, so neither sends a stale version.
const ROLLBACK_KEY = ['settings', 'runtime', 'rollback'] as const;

/**
 * The workspace's runtime settings (REQ-444). A save that loses a version race rereads and
 * resolves 'conflict' instead of failing, and `rollingBack` is true while a history rollback runs.
 */
export function useRuntimeSettings() {
  const { client } = useApi();
  const cache = useQueryClient();
  const rollingBack = useIsMutating({ mutationKey: ROLLBACK_KEY }) > 0;
  const queryKey = queryKeys.runtimeSettings();
  const settings = useQuery({
    queryKey,
    queryFn: ({ signal }) => listRuntimeSettings(client, signal),
    staleTime: Infinity,
    refetchOnMount: 'always',
  });
  const save = useMutation({
    mutationFn: async ({ key, write }: { key: RuntimeSettingKey; write: SettingWrite }) => {
      try {
        return await updateRuntimeSetting(client, key, write);
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 409) throw error;
        await settings.refetch();
        return 'conflict' as const;
      }
    },
    onSuccess: async (updated) => {
      if (updated === 'conflict') return;
      await cache.cancelQueries({ queryKey });
      void cache.invalidateQueries({ queryKey: queryKeys.audit() });
      await cache.invalidateQueries({ queryKey });
    },
  });
  return { settings, save, rollingBack };
}

/** One setting's versions, read each time its panel opens, and the rollbacks it offers. */
export function useSettingHistory(
  setting: WorkspaceSetting,
  all: readonly WorkspaceSetting[],
  section: 'limits' | 'security',
) {
  const { client } = useApi();
  const cache = useQueryClient();
  const key: RuntimeSettingKey = setting.key;
  const history = useQuery({
    queryKey: queryKeys.settingHistory(key),
    queryFn: ({ signal }) => getSettingHistory(client, key, signal),
    refetchOnMount: 'always',
  });
  const rollback = useMutation({
    mutationKey: ROLLBACK_KEY,
    mutationFn: async (action: RollbackAction): Promise<RollbackOutcome> => {
      try {
        if (action.kind === 'one') {
          await rollbackSetting(client, key, {
            to_version: action.entry.version,
            version: setting.version,
          });
          return {
            kind: 'done',
            message: `Rolled back to version ${String(action.entry.version)}.`,
          };
        }
        const versions = Object.fromEntries(all.map((s) => [s.key, s.version]));
        await rollbackAllSettings(client, { section, before: action.entry.at, versions });
        return {
          kind: 'done',
          message: 'Every setting here was restored to how it was before that change.',
        };
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        if (error.status === 409) return { kind: 'conflict' };
        // A bound value or history past retention: the api says which, in words the admin can act on.
        if (error.status === 403 || error.status === 422) {
          return { kind: 'refused', message: error.message };
        }
        throw error;
      }
    },
    onSettled: async () => {
      void cache.invalidateQueries({ queryKey: queryKeys.audit() });
      await cache.invalidateQueries({ queryKey: queryKeys.runtimeSettings() });
    },
  });
  return { history, rollback };
}
