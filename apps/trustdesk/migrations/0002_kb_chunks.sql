-- Up Migration
-- Knowledge-base chunks for retrieval (REQ-542). Rebuilt from kb_documents on every seed, so
-- nothing else may point at a chunk row; citations carry the chunk id as text.
SET lock_timeout = '5s';

CREATE TABLE trustdesk.kb_chunks (
  chunk_id text PRIMARY KEY,
  doc_id text NOT NULL REFERENCES trustdesk.kb_documents (doc_id),
  seq integer NOT NULL CHECK (seq >= 1),
  heading text NOT NULL,
  text text NOT NULL,
  -- The heading names what a section is about, so a match there ranks above one in the text.
  tsv tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('english', heading), 'A') || setweight(to_tsvector('english', text), 'B')
  ) STORED,
  UNIQUE (doc_id, seq)
);

CREATE INDEX kb_chunks_tsv ON trustdesk.kb_chunks USING gin (tsv);
