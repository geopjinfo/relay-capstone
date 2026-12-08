import { pino } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { KnowledgeBase, KnowledgeBaseRepository, UnitOfWork } from '@relay/db';
import {
  knowledgeBaseReads,
  MAX_KNOWLEDGE_BASE_READS,
} from '../../../src/services/knowledge-base-reads.js';

const log = pino({ level: 'silent' });
const base = (name: string): KnowledgeBase => ({
  name,
  embeddingModel: 'm',
  createdBy: null,
  createdAt: new Date(0),
});

describe('publish knowledge base reads (REQ-475)', () => {
  it('REQ-475: reads at most 20 names in one transaction and maps each to whether it exists', async () => {
    const get = vi.fn((name: string) => Promise.resolve(name.startsWith('kb') ? base(name) : null));
    let transactions = 0;
    const uow: UnitOfWork<{ knowledgeBases: Pick<KnowledgeBaseRepository, 'get'> }> = {
      transaction: (fn) => {
        transactions += 1;
        return fn({ knowledgeBases: { get } });
      },
    };
    const reads = knowledgeBaseReads(uow, log);
    const names = [...Array.from({ length: 25 }, (_, i) => `kb${String(i)}`), 'nope'];
    const found = await reads(['kb1', 'nope']);
    expect(found).toEqual(
      new Map([
        ['kb1', true],
        ['nope', false],
      ]),
    );
    const capped = await reads(names);
    expect(capped.size).toBe(MAX_KNOWLEDGE_BASE_READS);
    expect(transactions).toBe(2);
  });

  it('REQ-475: a failed read checks nothing rather than blocking publish', async () => {
    const uow: UnitOfWork<{ knowledgeBases: Pick<KnowledgeBaseRepository, 'get'> }> = {
      transaction: () => Promise.reject(new Error('database down')),
    };
    const reads = knowledgeBaseReads(uow, log);
    expect(await reads(['kb1'])).toEqual(new Map());
  });
});
