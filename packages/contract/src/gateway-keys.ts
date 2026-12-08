import { z } from 'zod';
import { Timestamp } from './common.js';

/** The gateway's cap on active keys per workspace (REQ-423, D-1610); revoked keys don't count. */
export const MAX_ACTIVE_GATEWAY_KEYS = 20;

const Micros = z.string().regex(/^\d{1,16}$/);
// The same shape as a provider connection's route selector (`<connection>/<model>`), bounded.
const Route = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/);

function hasControl(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const n = text.charCodeAt(i);
    if (n < 0x20 || (n >= 0x7f && n <= 0x9f)) return true;
  }
  return false;
}

/** A gateway key for an app outside Relay, as the api shows it: never the key (REQ-423). */
export const GatewayKey = z.strictObject({
  id: z.string().regex(/^ext_[0-9a-f-]{36}$/),
  label: z.string().min(1).max(100),
  routes: z.array(Route).min(1).max(20).describe('The `<connection>/<model>` routes it may call'),
  rpm_limit: z.int().min(1).max(10_000),
  monthly_budget_micros: Micros,
  spent_this_month_micros: Micros.describe('Spend so far this UTC month'),
  created_at: Timestamp,
  revoked_at: Timestamp.nullable(),
});
export type GatewayKey = z.infer<typeof GatewayKey>;

export const GatewayKeyList = z.strictObject({ keys: z.array(GatewayKey).max(100) });
export type GatewayKeyList = z.infer<typeof GatewayKeyList>;

/** `POST /ai/gateway-keys`: the same bounds the gateway applies, checked here first. */
export const GatewayKeyInput = z.strictObject({
  label: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .refine((l) => !hasControl(l), { error: 'label must not hold control characters' }),
  routes: z
    .array(Route)
    .min(1)
    .max(20)
    .refine((r) => new Set(r).size === r.length, { error: 'routes must not repeat' }),
  rpm_limit: z.int().min(1).max(10_000),
  monthly_budget_micros: z
    .string()
    .regex(/^\d{1,13}$/)
    .refine((v) => BigInt(v) <= 1_000_000_000_000n, { error: 'at most 1000000000000 micros' }),
});
export type GatewayKeyInput = z.infer<typeof GatewayKeyInput>;

/** The one answer that carries the key: shown once, then only its hash exists, at the gateway. */
export const MintedGatewayKey = GatewayKey.extend({
  key: z.string().regex(/^prism_[A-Za-z0-9_-]{43}$/),
});
export type MintedGatewayKey = z.infer<typeof MintedGatewayKey>;

export const GatewayKeyParams = z.strictObject({ keyId: z.string().regex(/^ext_[0-9a-f-]{36}$/) });
