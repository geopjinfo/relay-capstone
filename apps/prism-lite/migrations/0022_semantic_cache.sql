-- Up Migration
-- REQ-524: the semantic cache. An entry is one answer with the vector of the prompt that got
-- it, never the prompt text. Every lookup is pinned to one key, one scope (alias, params and
-- the conversation before the last user message) and one embedding model, so an entry is only
-- ever compared with prompts from the same key under the same terms, by the same model.
SET LOCAL lock_timeout = '5s';

CREATE TABLE prism.semantic_cache (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  key_id text NOT NULL REFERENCES prism.keys (id),
  -- SHA-256 hex over the key id, alias, max_tokens, the params and the earlier messages.
  scope_hash text NOT NULL CHECK (scope_hash ~ '^[0-9a-f]{64}$'),
  -- The model and its file's hash prefix, as the embedder names itself.
  embed_model text NOT NULL CHECK (char_length(embed_model) BETWEEN 1 AND 200),
  -- SHA-256 hex over the normalised prompt: an equal prompt is a hit without embedding it.
  prompt_hash text NOT NULL CHECK (prompt_hash ~ '^[0-9a-f]{64}$'),
  embedding real[] NOT NULL
    CHECK (array_ndims(embedding) = 1 AND cardinality(embedding) BETWEEN 1 AND 4096),
  provider text NOT NULL,
  model text NOT NULL,
  body jsonb NOT NULL,
  prompt_tokens integer CHECK (prompt_tokens >= 0),
  completion_tokens integer CHECK (completion_tokens >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  -- A second answer to the same prompt in the same scope replaces the first.
  CONSTRAINT semantic_cache_prompt UNIQUE (key_id, scope_hash, embed_model, prompt_hash)
);

-- The lookup's scan: a scope's newest entries first.
CREATE INDEX semantic_cache_scope ON prism.semantic_cache (key_id, scope_hash, embed_model, created_at DESC, id DESC);
-- The purge's scan: oldest expiry first.
CREATE INDEX semantic_cache_expiry ON prism.semantic_cache (expires_at);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'prism_gateway') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON prism.semantic_cache TO prism_gateway;
  ELSE
    RAISE WARNING 'prism_gateway role is absent; grant it semantic cache access after it is provisioned';
  END IF;
END
$$;
