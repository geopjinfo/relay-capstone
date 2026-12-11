import {
  POSTURE_KEY_ROTATION_DAYS,
  POSTURE_KEY_UNUSED_DAYS,
  POSTURE_SECRET_ROTATION_DAYS,
  POSTURE_SEVERITIES,
  POSTURE_WARNING_CODES,
  type PostureSeverity,
  type PostureWarningCode,
} from '@relay/contract';
import { validateDefinition, type Catalog, type WorkflowDefinition } from '@relay/engine';

/** One warning before it goes on the wire; the controller renames the fields. */
export interface PostureFinding {
  readonly code: PostureWarningCode;
  readonly severity: PostureSeverity;
  readonly targetType: 'platform' | 'workflow' | 'user' | 'api_key' | 'secret';
  readonly targetId: string | null;
  readonly version: number | null;
  readonly path: string | null;
  readonly message: string;
  readonly fix: string;
}

/**
 * What an acceptance is about (REQ-602): the target, the version and the path. A new workflow
 * version, a different key or admin, or a moved step makes a new subject, so the warning shows
 * again even with the old acceptance still on file.
 */
export function subjectOf(f: {
  readonly targetType: string;
  readonly targetId: string | null;
  readonly version: number | null;
  readonly path: string | null;
}): string {
  return [
    f.targetType,
    f.targetId ?? '',
    f.version === null ? '' : String(f.version),
    f.path ?? '',
  ].join('|');
}

export const isPostureCode = (c: string): c is PostureWarningCode =>
  POSTURE_WARNING_CODES.some((k) => k === c);

/** Fixed per code, so the same data always ranks the same way (D-1575). */
export const POSTURE_SEVERITY: Readonly<Record<PostureWarningCode, PostureSeverity>> = {
  demo_token_accepted: 'high',
  approval_path_missing: 'high',
  approval_already_used: 'high',
  ai_input_unguarded: 'medium',
  admin_without_mfa: 'medium',
  webhook_unsigned: 'medium',
  api_key_unused: 'low',
  api_key_old: 'low',
  secret_never_rotated: 'low',
};

const DAY_MS = 86_400_000;
const olderThan = (d: Date, days: number, at: Date) => at.getTime() - d.getTime() > days * DAY_MS;

const FEATURES = '#/settings/admin/features';
const builder = (id: string) => `#/workflows/${encodeURIComponent(id)}/builder`;

function finding(
  code: PostureWarningCode,
  rest: Omit<PostureFinding, 'code' | 'severity' | 'version' | 'path'> &
    Partial<Pick<PostureFinding, 'version' | 'path'>>,
): PostureFinding {
  return {
    code,
    severity: POSTURE_SEVERITY[code],
    version: rest.version ?? null,
    path: rest.path ?? null,
    ...rest,
  };
}

/** True when a prompt looks anything up, so run data reaches the model. */
function templatesInput(params: unknown): boolean {
  if (typeof params !== 'object' || params === null || !('prompt' in params)) return false;
  const { prompt } = params;
  return typeof prompt === 'string' && prompt.includes('{{');
}

/**
 * What a published version's definition shows (REQ-600): side effects no approval covers (the
 * publish warning, read again so older versions count), ai steps fed run data with no input
 * guard, and a webhook trigger checked only by the shared secret.
 */
export function definitionFindings(
  wf: { readonly id: string; readonly version: number; readonly definition: WorkflowDefinition },
  catalog: Catalog,
  /** What publish allows here: a guard needs RELAY_AI_INPUT_GUARD, a signature RELAY_SECRETS. */
  allows: { readonly aiInputGuard: boolean; readonly signing: boolean },
): PostureFinding[] {
  const out: PostureFinding[] = [];
  const { id, version, definition: def } = wf;
  for (const w of validateDefinition(def, catalog).warnings) {
    if (w.code !== 'approval_path_missing' && w.code !== 'approval_already_used') continue;
    out.push(
      finding(w.code, {
        targetType: 'workflow',
        targetId: id,
        version,
        path: w.path,
        message: w.message,
        fix: builder(id),
      }),
    );
  }
  if (def.guards?.ai_input === undefined) {
    def.nodes.forEach((node, i) => {
      if (node.type !== 'ai' || !templatesInput(node.params)) return;
      out.push(
        finding('ai_input_unguarded', {
          targetType: 'workflow',
          targetId: id,
          version,
          path: `nodes.${String(i)}`,
          message: allows.aiInputGuard
            ? `AI step "${node.id}" reads run data with no input guard set on the workflow`
            : `AI step "${node.id}" reads run data, and the input guard (RELAY_AI_INPUT_GUARD) is off`,
          // Publish refuses a guard while the flag is off, so the fix starts with the flag.
          fix: allows.aiInputGuard ? builder(id) : FEATURES,
        }),
      );
    });
  }
  if (def.trigger.type === 'webhook' && def.trigger.signing_secret === undefined) {
    out.push(
      finding('webhook_unsigned', {
        targetType: 'workflow',
        targetId: id,
        version,
        path: 'trigger',
        message: allows.signing
          ? 'The webhook is checked only by the shared X-Relay-Secret header, not a signature'
          : 'The webhook is checked only by the shared X-Relay-Secret header; signing needs the secrets store (RELAY_SECRETS)',
        fix: allows.signing ? builder(id) : FEATURES,
      }),
    );
  }
  return out;
}

export function keyFindings(
  keys: readonly {
    readonly id: string;
    readonly name: string;
    readonly createdAt: Date;
    readonly expiresAt: Date | null;
    readonly revokedAt: Date | null;
    readonly lastUsedAt: Date | null;
  }[],
  at: Date,
): PostureFinding[] {
  const out: PostureFinding[] = [];
  for (const k of keys) {
    if (k.revokedAt !== null || (k.expiresAt !== null && k.expiresAt <= at)) continue;
    const fix = '#/settings/admin/api-keys';
    if (olderThan(k.lastUsedAt ?? k.createdAt, POSTURE_KEY_UNUSED_DAYS, at))
      out.push(
        finding('api_key_unused', {
          targetType: 'api_key',
          targetId: k.id,
          message: `API key "${k.name}" has not been used for over ${String(POSTURE_KEY_UNUSED_DAYS)} days`,
          fix,
        }),
      );
    // A key with an expiry rotates itself; one without should be replaced on a schedule.
    if (k.expiresAt === null && olderThan(k.createdAt, POSTURE_KEY_ROTATION_DAYS, at))
      out.push(
        finding('api_key_old', {
          targetType: 'api_key',
          targetId: k.id,
          message: `API key "${k.name}" has no expiry and is over ${String(POSTURE_KEY_ROTATION_DAYS)} days old`,
          fix,
        }),
      );
  }
  return out;
}

export function secretFindings(
  secrets: readonly {
    readonly name: string;
    readonly currentVersion: number | null;
    readonly versions: number;
    readonly updatedAt: Date;
  }[],
  at: Date,
): PostureFinding[] {
  return secrets
    .filter(
      (s) =>
        s.currentVersion !== null &&
        s.versions === 1 &&
        olderThan(s.updatedAt, POSTURE_SECRET_ROTATION_DAYS, at),
    )
    .map((s) =>
      finding('secret_never_rotated', {
        targetType: 'secret',
        targetId: s.name,
        message: `Secret "${s.name}" has never been rotated and is over ${String(POSTURE_SECRET_ROTATION_DAYS)} days old`,
        fix: '#/settings/admin/secrets',
      }),
    );
}

export function adminFindings(
  admins: readonly { readonly user_id: string; readonly email: string; readonly role: string }[],
): PostureFinding[] {
  return admins.map((a) =>
    finding('admin_without_mfa', {
      targetType: 'user',
      targetId: a.user_id,
      message: `${a.role === 'owner' ? 'Owner' : 'Admin'} ${a.email} signs in only through SSO, and with RELAY_OIDC_MFA=idp Relay does not check a second factor`,
      fix: '#/settings/admin/security',
    }),
  );
}

export function demoTokenFinding(): PostureFinding {
  return finding('demo_token_accepted', {
    targetType: 'platform',
    targetId: null,
    message: 'RELAY_DEMO_TOKEN is still accepted, so anyone holding it can call the api',
    fix: '#/settings/admin/system',
  });
}

/** Most severe first, then by code order, target and path, so the list is stable. */
export function sortFindings(list: readonly PostureFinding[]): PostureFinding[] {
  const rank = (f: PostureFinding) =>
    POSTURE_SEVERITIES.indexOf(f.severity) * 100 + POSTURE_WARNING_CODES.indexOf(f.code);
  // Plain code-unit order, not the locale's, and node paths by index so nodes.2 comes before nodes.10.
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  const nodeIndex = (p: string | null) => {
    const m = p === null ? null : /^nodes\.(\d+)/.exec(p);
    return m === null ? -1 : Number(m[1]);
  };
  return [...list].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      cmp(a.targetId ?? '', b.targetId ?? '') ||
      nodeIndex(a.path) - nodeIndex(b.path) ||
      cmp(a.path ?? '', b.path ?? ''),
  );
}
