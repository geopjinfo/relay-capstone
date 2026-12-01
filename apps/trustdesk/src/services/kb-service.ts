import { TrustdeskError } from '../domain/errors.js';
import { searchWords } from '../domain/kb.js';
import type { KbHit, KbRepository } from './ports.js';

export interface KbService {
  search(query: string, limit: number): Promise<KbHit[]>;
}

export function createKbService(kb: KbRepository): KbService {
  return {
    async search(query, limit) {
      const words = searchWords(query);
      if (words.length === 0)
        throw new TrustdeskError('invalid_request', 'the query has no letters or digits');
      return kb.search(words, limit);
    },
  };
}
