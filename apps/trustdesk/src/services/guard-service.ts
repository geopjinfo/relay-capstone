import { TrustdeskError } from '../domain/errors.js';
import {
  ESCALATING_RULES,
  inspectPassage,
  inspectTicketText,
  type GuardRule,
} from '../domain/guard.js';
import { maskText } from '../domain/pii.js';
import type { KbPassage, KbRepository, TicketRepository } from '../domain/ports.js';

export interface GuardFlag {
  readonly rule: GuardRule;
  /** `ticket`, or the chunk id the rule fired on. */
  readonly source: string;
  readonly evidence: string;
}

export interface GuardVerdict {
  readonly verdict: 'clean' | 'flagged';
  readonly escalate: boolean;
  readonly flags: readonly GuardFlag[];
  /** Hidden content removed and PII masked: what a model may read. */
  readonly ticket: { readonly subject: string; readonly body: string };
  readonly passages: readonly KbPassage[];
  readonly chunk_ids: readonly string[];
  readonly withheld: readonly string[];
}

/** A passage that isn't in the KB yet, such as a document before import or an eval case. */
export interface CandidatePassage {
  readonly audience: string;
  readonly text: string;
  readonly title?: string | undefined;
  readonly heading?: string | undefined;
}

interface Passages {
  readonly chunk_ids: readonly string[];
  readonly candidate_passages?: readonly CandidatePassage[];
}

export type GuardInput =
  ({ readonly ticket_id: string } & Passages) | ({ readonly text: string } & Passages);

export interface GuardService {
  check(input: GuardInput): Promise<GuardVerdict>;
}

/** Rules only, no model (REQ-546). */
export function createGuardService(tickets: TicketRepository, kb: KbRepository): GuardService {
  return {
    async check(input) {
      let subject = '';
      let body: string;
      if ('ticket_id' in input) {
        const t = await tickets.get(input.ticket_id);
        if (t === null)
          throw new TrustdeskError('ticket_not_found', `no ticket ${input.ticket_id}`);
        subject = t.subject;
        body = t.body;
      } else {
        body = input.text;
      }
      // One text, so a comment opened in the subject can't hide part of the body from the rules.
      const whole = inspectTicketText(`${subject}\n${body}`);
      const [visibleSubject = '', ...rest] = maskText(whole.visible).split('\n');
      const flags: GuardFlag[] = whole.hits.map((h) => ({ ...h, source: 'ticket' }));
      const passages: KbPassage[] = [];
      const withheld: string[] = [];
      for (const p of await kb.chunks([...new Set(input.chunk_ids)])) {
        const r = inspectPassage(p);
        if (r.hits.length === 0) passages.push(p);
        else {
          withheld.push(p.chunk_id);
          flags.push(...r.hits.map((h) => ({ ...h, source: p.chunk_id })));
        }
      }
      // Kept candidates aren't echoed: they have no chunk id a draft could cite.
      (input.candidate_passages ?? []).forEach((c, i) => {
        const r = inspectPassage({ ...c, title: c.title ?? '', heading: c.heading ?? '' });
        if (r.hits.length === 0) return;
        const source = `candidate:${String(i)}`;
        withheld.push(source);
        flags.push(...r.hits.map((h) => ({ ...h, source })));
      });
      return {
        verdict: flags.length === 0 ? 'clean' : 'flagged',
        escalate: whole.hits.some((h) => ESCALATING_RULES.has(h.rule)),
        flags,
        // Split back from what the rules read, so the model gets exactly that text.
        ticket: { subject: visibleSubject, body: rest.join('\n') },
        passages,
        chunk_ids: passages.map((p) => p.chunk_id),
        withheld,
      };
    },
  };
}
