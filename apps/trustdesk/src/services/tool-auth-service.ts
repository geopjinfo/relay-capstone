import { createHash, timingSafeEqual } from 'node:crypto';
import { TrustdeskError } from '../domain/errors.js';

export interface ToolAuthService {
  /** Throws `tool_forbidden` unless the caller sent the gated order_action credential. */
  require(authorization: string | undefined): void;
}

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();

// Digests make the compare constant-time whatever the token's length; null turns the tool off.
export function createToolAuthService(toolToken: string | null): ToolAuthService {
  const expected = toolToken === null ? null : digest(toolToken);
  return {
    require(authorization) {
      const token = /^Bearer[ ]+(\S+)[ ]*$/i.exec(authorization ?? '')?.[1];
      if (expected !== null && token !== undefined && timingSafeEqual(digest(token), expected))
        return;
      throw new TrustdeskError(
        'tool_forbidden',
        "tool calls take only the gated order_action node's credential",
      );
    },
  };
}
