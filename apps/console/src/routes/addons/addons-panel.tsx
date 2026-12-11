import type { DemoChatResponse, DemoCompileResponse } from '@relay/contract';
import { useId, useState, type JSX } from 'react';
import { ApiError, type ApiClient } from '../../api/api-fetch.js';
import { Button } from '../../components/button.js';
import { ErrorBanner } from '../../components/error-banner.js';
import { JsonView } from '../../components/json-view.js';
import { Panel } from '../../components/panel.js';
import {
  useAddonChat,
  useAddonCompile,
  useAddonOffer,
  useProviderKeyStore,
  type AddonBase,
  type ProviderKeyStore,
} from './use-addons.js';

/** The page's words for each refusal, so a visitor reads what to do instead of a code. */
function refusal(error: unknown): string | null {
  if (!(error instanceof ApiError)) return null;
  switch (error.code) {
    case 'provider_key_required':
      return error.message;
    case 'model_upstream_failed':
      return error.message;
    case 'rate_limited':
      return 'You have used this hour’s model calls. Try again later.';
    case 'queue_full':
      return 'Too many model calls are running right now. Try again in a minute.';
    case null:
    default:
      return null;
  }
}

function Refused(props: { error: unknown }): JSX.Element | null {
  const words = refusal(props.error);
  if (words !== null) return <p role="alert">{words}</p>;
  return <ErrorBanner error={props.error} />;
}

function Draft(props: { result: DemoCompileResponse }): JSX.Element {
  const { result } = props;
  if ('refusal' in result) {
    return (
      <div className="flex flex-col gap-1">
        <p>The compiler declined: {result.refusal.reason}</p>
        {result.refusal.missing_capabilities.length > 0 && (
          <p>Missing: {result.refusal.missing_capabilities.join(', ')}</p>
        )}
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      <p>{result.explanation}</p>
      {result.warnings.length > 0 && (
        <ul aria-label="Warnings">
          {result.warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      )}
      {result.questions !== undefined && result.questions.length > 0 && (
        <ul aria-label="Open questions">
          {result.questions.map((q) => (
            <li key={q}>{q}</li>
          ))}
        </ul>
      )}
      <JsonView value={result.definition} label="Compiled draft" />
      <p>This draft was not saved anywhere.</p>
    </div>
  );
}

function Answer(props: { result: DemoChatResponse }): JSX.Element {
  const r = props.result;
  return (
    <div className="flex flex-col gap-1">
      <p className="whitespace-pre-wrap">{r.answer}</p>
      <p className="text-sm">
        {r.provider ?? 'provider unknown'} · {r.model} · {String(r.latency_ms)} ms
        {r.cost_usd === null ? '' : ` · $${r.cost_usd}`}
      </p>
    </div>
  );
}

/**
 * The NL compiler and a gateway chat on the caller's own model key (REQ-653), on the Try page
 * and the signed-in AI add-ons page. The key stays in this tab's sessionStorage and rides each
 * call in one header; the page says so beside the field. A server without the add-ons answers
 * 404 and the panel stays out.
 */
export function AddonsPanel(props: {
  client: ApiClient;
  base: AddonBase;
  /** Tests pass their own; the page uses this tab's sessionStorage. */
  keys?: ProviderKeyStore;
}): JSX.Element | null {
  const { client, base } = props;
  const keys = useProviderKeyStore(props.keys);
  const headingId = useId();
  const keyId = useId();
  const noteId = useId();
  const modelId = useId();
  const describeId = useId();
  const promptId = useId();
  const addons = useAddonOffer(client, base);
  const [saved, setSaved] = useState<string | null>(() => keys.get());
  const [typed, setTyped] = useState('');
  const [model, setModel] = useState<string | null>(null);
  const [description, setDescription] = useState('');
  const [prompt, setPrompt] = useState('');
  const picked = model ?? addons.data?.models[0] ?? '';
  const compile = useAddonCompile(client, base);
  const chat = useAddonChat(client, base);

  if (addons.isPending) return null;
  // 404: this server doesn't offer the add-ons, so there is nothing to show.
  if (addons.isError) {
    // 403: a viewer, who may not call them.
    return addons.error instanceof ApiError &&
      (addons.error.status === 404 || addons.error.status === 403) ? null : (
      <ErrorBanner error={addons.error} onRetry={() => void addons.refetch()} />
    );
  }
  const offer = addons.data;
  return (
    <div className="grid min-w-0 content-start gap-4">
      <Panel titleId={headingId} title="Try the AI add-ons with your own key">
        <p id={noteId} className="m-0 max-w-prose text-sm text-fg-muted">
          Your model key stays in this browser tab only (session storage) and is cleared when you
          close the tab or press Forget key. Each call sends it over HTTPS to Relay&apos;s AI
          gateway, which passes it to the model provider for that one call. Relay never saves it,
          logs it or caches the answer. Use a key with a low spending limit; the calls are billed to
          it. You get {String(offer.calls_per_hour)} calls an hour.
        </p>
        {saved === null ? (
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              const key = typed.trim();
              if (key === '') return;
              keys.set(key);
              setSaved(key);
              setTyped('');
            }}
          >
            <label htmlFor={keyId} className="grid min-w-0 flex-[1_1_16rem] gap-1 text-sm">
              Your model key
              <input
                id={keyId}
                className="font-mono"
                type="password"
                autoComplete="off"
                spellCheck={false}
                aria-describedby={noteId}
                value={typed}
                onChange={(e) => {
                  setTyped(e.target.value);
                }}
              />
            </label>
            <Button type="submit">Use this key</Button>
          </form>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <p className="m-0 text-sm">A key ending in {saved.slice(-4)} is set for this tab.</p>
            <Button
              variant="secondary"
              onClick={() => {
                keys.clear();
                setSaved(null);
                compile.reset();
                chat.reset();
              }}
            >
              Forget key
            </Button>
          </div>
        )}
        <div className="flex flex-col gap-1 text-sm">
          <label htmlFor={modelId}>Model</label>
          <select
            id={modelId}
            value={picked}
            onChange={(e) => {
              setModel(e.target.value);
            }}
          >
            {offer.models.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </select>
        </div>
      </Panel>
      <div className="grid items-start gap-4 xl:grid-cols-2">
        {offer.compiler && (
          <Panel titleId={`${headingId}-compile`} title="Describe a workflow">
            <form
              className="flex flex-col gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (saved !== null && !compile.isPending)
                  compile.mutate({ key: saved, description, model: picked });
              }}
            >
              <label htmlFor={describeId}>What should the workflow do?</label>
              <textarea
                id={describeId}
                rows={3}
                className="w-full rounded-control border p-2 text-sm"
                maxLength={offer.prompt_max}
                value={description}
                onChange={(e) => {
                  setDescription(e.target.value);
                }}
              />
              <div>
                <Button
                  type="submit"
                  disabled={saved === null || description.trim() === ''}
                  aria-disabled={compile.isPending}
                >
                  {compile.isPending ? 'Compiling…' : 'Compile a draft'}
                </Button>
              </div>
              <div aria-live="polite">
                {compile.isSuccess && <Draft result={compile.data} />}
                {compile.isError && <Refused error={compile.error} />}
              </div>
            </form>
          </Panel>
        )}
        {offer.gateway && (
          <Panel titleId={`${headingId}-chat`} title="Ask through the gateway">
            <form
              className="flex flex-col gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (saved !== null && !chat.isPending)
                  chat.mutate({ key: saved, prompt, model: picked });
              }}
            >
              <label htmlFor={promptId}>Prompt</label>
              <textarea
                id={promptId}
                rows={3}
                className="w-full rounded-control border p-2 text-sm"
                maxLength={offer.prompt_max}
                value={prompt}
                onChange={(e) => {
                  setPrompt(e.target.value);
                }}
              />
              <div>
                <Button
                  type="submit"
                  disabled={saved === null || prompt.trim() === ''}
                  aria-disabled={chat.isPending}
                >
                  {chat.isPending ? 'Sending…' : 'Send'}
                </Button>
              </div>
              <div aria-live="polite">
                {chat.isSuccess && <Answer result={chat.data} />}
                {chat.isError && <Refused error={chat.error} />}
              </div>
            </form>
          </Panel>
        )}
      </div>
    </div>
  );
}
