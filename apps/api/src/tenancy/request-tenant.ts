import { AsyncLocalStorage } from 'node:async_hooks';
import type { TenancyMode } from '@relay/contract';
import { DEFAULT_WORKSPACE_ID, type WorkspaceScope } from '@relay/db';

/** The workspace a request or background task acts in (REQ-710, ADR-0012). */
export interface TenantContext {
  readonly workspaceId: string;
}

// Mutable on purpose: the root hook opens an empty slot and the platform hook, which runs later
// in the same async context, fills it.
interface Slot {
  tenant: TenantContext | null;
}

const slots = new AsyncLocalStorage<Slot>();
/** The one workspace of a single-mode install, and where the shared demo token acts. */
export const DEFAULT_TENANT: TenantContext = { workspaceId: DEFAULT_WORKSPACE_ID };
let mode: TenancyMode = 'single';

/** Called once by the composition root; tests that never call it run in single mode. */
export function setTenancyMode(next: TenancyMode): void {
  mode = next;
}

export function tenancyMode(): TenancyMode {
  return mode;
}

/** A unit of work asked for its workspace outside any tenant: a bug, refused rather than guessed. */
export class UnscopedError extends Error {
  constructor() {
    super('no tenant context: this call ran outside a request or a per-workspace task');
    this.name = 'UnscopedError';
  }
}

/** Runs `fn` with an empty tenant slot that a later hook in the same request fills. */
export function withTenantSlot<T>(fn: () => T): T {
  return slots.run({ tenant: null }, fn);
}

/**
 * Records the authenticated request's tenant. Without a slot (a hook tested on its own) nothing
 * is kept, and multi mode then refuses the request's first transaction.
 */
export function setRequestTenant(tenant: TenantContext): void {
  const slot = slots.getStore();
  if (slot !== undefined) slot.tenant = tenant;
}

/** Runs a background task as one workspace (schedules, sweeps), never across tenants. */
export function runAsTenant<T>(tenant: TenantContext, fn: () => T): T {
  return slots.run({ tenant }, fn);
}

/**
 * The tenant of the current request or task. Single mode falls back to the one workspace, so
 * public routes and background loops behave as before; multi mode refuses instead (D-2003).
 */
export function currentTenant(): TenantContext {
  const tenant = slots.getStore()?.tenant ?? null;
  if (tenant !== null) return tenant;
  if (mode === 'single') return DEFAULT_TENANT;
  throw new UnscopedError();
}

/** The tenant set so far, or null; never throws. For log lines only (REQ-717). */
export function peekTenant(): TenantContext | null {
  return slots.getStore()?.tenant ?? null;
}

/**
 * The request's tenant, or the install's default workspace before one is known. Only for steps
 * that run ahead of tenant resolution, such as login (D-2007); everything else uses currentTenant.
 */
export function tenantOrDefault(): TenantContext {
  return slots.getStore()?.tenant ?? DEFAULT_TENANT;
}

export function currentScope(): WorkspaceScope {
  return { workspaceId: currentTenant().workspaceId };
}

export function currentWorkspaceId(): string {
  return currentTenant().workspaceId;
}

/**
 * A service's workspace: a fixed id (tests, one-off tools) or a function read at the moment of
 * use, which the composition root passes so each request acts in its own workspace (REQ-711).
 */
export type WorkspaceRef = string | (() => string);

export function workspaceOf(ref: WorkspaceRef): string {
  return typeof ref === 'function' ? ref() : ref;
}
