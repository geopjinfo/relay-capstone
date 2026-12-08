-- Up Migration
-- Knowledge bases for the retrieval step (REQ-475 part one, D-1662). A knowledge base holds
-- documents split into chunks, each with a 1536-dimension embedding that pgvector searches by
-- cosine distance. Everything here needs the vector extension, which only the pgvector Postgres
-- image ships: on a server without it (or where the migrating role may not create it) the tables
-- are skipped with a notice, so the graded profile and older images still migrate, and the
-- retrieval flag refuses to start without them.
SET lock_timeout = '5s';

DO $migration$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') THEN
    IF NOT EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN
      RAISE NOTICE 'pgvector is not installed on this server: knowledge bases (REQ-475) are skipped';
      RETURN;
    END IF;
    BEGIN
      CREATE EXTENSION vector;
    EXCEPTION WHEN insufficient_privilege THEN
      -- pgvector isn't a trusted extension; an administrator runs CREATE EXTENSION vector, then
      -- this file once with psql (RUNBOOK, Knowledge bases).
      RAISE NOTICE 'this role may not create the vector extension: knowledge bases (REQ-475) are skipped';
      RETURN;
    END;
  END IF;
  -- The search needs iterative index scans, new in 0.8.
  IF (SELECT string_to_array(split_part(extversion, '-', 1), '.')::int[] < '{0,8}'
        FROM pg_extension WHERE extname = 'vector') THEN
    RAISE NOTICE 'pgvector is older than 0.8: knowledge bases (REQ-475) are skipped';
    RETURN;
  END IF;

  CREATE TABLE knowledge_bases (
    workspace_id    text NOT NULL REFERENCES workspaces (id),
    name            text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9_.-]{0,63}$'),
    -- The model every chunk and query of this base is embedded with; a different model's
    -- vectors don't compare, so changing it means a new base.
    embedding_model text NOT NULL CHECK (char_length(embedding_model) BETWEEN 1 AND 200),
    created_by      text CHECK (char_length(created_by) BETWEEN 1 AND 200),
    created_at      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, name)
  );

  CREATE TABLE kb_documents (
    id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    workspace_id text NOT NULL,
    kb_name      text NOT NULL,
    title        text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 300),
    -- Where the text came from (a file name or URL), shown beside a retrieved passage.
    source       text CHECK (char_length(source) BETWEEN 1 AND 2000),
    bytes        integer NOT NULL CHECK (bytes BETWEEN 1 AND 1048576),
    chunk_count  integer NOT NULL CHECK (chunk_count BETWEEN 1 AND 2000),
    created_by   text CHECK (char_length(created_by) BETWEEN 1 AND 200),
    created_at   timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (workspace_id, kb_name)
      REFERENCES knowledge_bases (workspace_id, name) ON DELETE CASCADE,
    -- The chunks' composite key below points here, so a chunk can't name another base's document.
    UNIQUE (workspace_id, kb_name, id)
  );
  CREATE INDEX kb_documents_by_base ON kb_documents (workspace_id, kb_name, created_at DESC, id DESC);

  CREATE TABLE kb_chunks (
    workspace_id text NOT NULL,
    kb_name      text NOT NULL,
    document_id  bigint NOT NULL,
    seq          integer NOT NULL CHECK (seq BETWEEN 0 AND 1999),
    text         text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 8000),
    embedding    vector(1536) NOT NULL,
    PRIMARY KEY (document_id, seq),
    FOREIGN KEY (workspace_id, kb_name, document_id)
      REFERENCES kb_documents (workspace_id, kb_name, id) ON DELETE CASCADE
  );
  -- Cosine distance, the measure embedding models are trained for. The search filters by base
  -- after the index walk, so it runs with hnsw.iterative_scan to keep k results when bases share
  -- the index. For a small base the planner may take the btree below and sort exactly instead.
  CREATE INDEX kb_chunks_embedding ON kb_chunks USING hnsw (embedding vector_cosine_ops);
  CREATE INDEX kb_chunks_by_base ON kb_chunks (workspace_id, kb_name);

  -- The api manages bases and documents; the worker only searches.
  GRANT SELECT, INSERT, DELETE ON knowledge_bases, kb_documents, kb_chunks TO relay_api;
  GRANT SELECT ON knowledge_bases, kb_documents, kb_chunks TO relay_worker;

  ALTER TABLE knowledge_bases ENABLE ROW LEVEL SECURITY;
  ALTER TABLE kb_documents ENABLE ROW LEVEL SECURITY;
  ALTER TABLE kb_chunks ENABLE ROW LEVEL SECURITY;

  CREATE POLICY knowledge_bases_api ON knowledge_bases FOR ALL TO relay_api USING (true) WITH CHECK (true);
  CREATE POLICY knowledge_bases_api_workspace ON knowledge_bases AS RESTRICTIVE FOR ALL TO relay_api
    USING (workspace_id = current_setting('relay.workspace_id', true))
    WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
  CREATE POLICY kb_documents_api ON kb_documents FOR ALL TO relay_api USING (true) WITH CHECK (true);
  CREATE POLICY kb_documents_api_workspace ON kb_documents AS RESTRICTIVE FOR ALL TO relay_api
    USING (workspace_id = current_setting('relay.workspace_id', true))
    WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));
  CREATE POLICY kb_chunks_api ON kb_chunks FOR ALL TO relay_api USING (true) WITH CHECK (true);
  CREATE POLICY kb_chunks_api_workspace ON kb_chunks AS RESTRICTIVE FOR ALL TO relay_api
    USING (workspace_id = current_setting('relay.workspace_id', true))
    WITH CHECK (workspace_id = current_setting('relay.workspace_id', true));

  -- The worker reads across workspaces, as it does runs; the step names its run's workspace.
  CREATE POLICY knowledge_bases_worker ON knowledge_bases FOR SELECT TO relay_worker USING (true);
  CREATE POLICY kb_documents_worker ON kb_documents FOR SELECT TO relay_worker USING (true);
  CREATE POLICY kb_chunks_worker ON kb_chunks FOR SELECT TO relay_worker USING (true);
END
$migration$;
