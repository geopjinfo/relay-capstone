import { useId, useRef, useState, type JSX, type SyntheticEvent } from 'react';
import { ApiError } from '../api/api-fetch.js';
import { Button } from '../components/button.js';
import { ErrorBanner } from '../components/error-banner.js';
import { MARK_MAX_BYTES, useIntegrationMark } from '../hooks/use-integrations.js';

type Read = { ok: true; text: string | null } | { ok: false; problem: string };

/** A chosen file's text; nothing chosen reads as null. The api runs the real checks. */
async function readSvg(field: string, input: HTMLInputElement | null): Promise<Read> {
  const entry = input?.files?.[0];
  if (entry === undefined || entry.size === 0) return { ok: true, text: null };
  if (entry.type !== 'image/svg+xml' && !entry.name.toLowerCase().endsWith('.svg'))
    return { ok: false, problem: `${field}: choose an SVG file` };
  if (entry.size > MARK_MAX_BYTES)
    return {
      ok: false,
      problem: `${field}: the file is over ${String(MARK_MAX_BYTES / 1024)} KiB`,
    };
  return { ok: true, text: await entry.text() };
}

/**
 * Upload or remove an imported integration's mark (REQ-511). Only an SVG: the api keeps shapes,
 * paint and gradients and refuses anything that runs or links, and says which part it refused.
 */
export function IntegrationMarkEditor(props: { name: string; hasMark: boolean }): JSX.Element {
  const { name } = props;
  const { upload, remove } = useIntegrationMark(name);
  const [problem, setProblem] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const lightId = useId();
  const darkId = useId();
  const lightInput = useRef<HTMLInputElement>(null);
  const darkInput = useRef<HTMLInputElement>(null);
  const busy = upload.isPending || remove.isPending;

  async function submit(event: SyntheticEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const form = event.currentTarget;
    setProblem(null);
    setNotice(null);
    remove.reset();
    const light = await readSvg('Light', lightInput.current);
    if (!light.ok) {
      setProblem(light.problem);
      return;
    }
    const dark = await readSvg('Dark', darkInput.current);
    if (!dark.ok) {
      setProblem(dark.problem);
      return;
    }
    if (light.text === null) {
      setProblem('Light: choose an SVG file');
      return;
    }
    upload.mutate(
      { light: light.text, ...(dark.text === null ? {} : { dark: dark.text }) },
      {
        onSuccess: () => {
          form.reset();
          setNotice('Mark saved.');
        },
        onError: (error) => {
          // The sanitiser's refusal names the field and the first thing it refused.
          if (error instanceof ApiError && error.code === 'invalid_mark') setProblem(error.message);
        },
      },
    );
  }

  // A refusal shows as its own line above; anything else gets the usual banner.
  const refusedUpload = upload.error instanceof ApiError && upload.error.code === 'invalid_mark';
  const unexpected = (refusedUpload ? null : upload.error) ?? remove.error;

  return (
    <details className="w-full text-sm">
      <summary className="cursor-pointer">
        Change mark <span className="visually-hidden">for {name}</span>
      </summary>
      <form className="mt-2 grid gap-2" onSubmit={(e) => void submit(e)}>
        <p className="m-0 text-fg-muted">
          An SVG of at most 32 KiB. Shapes, colours and gradients are kept; scripts, links, images
          and style sheets are refused.
        </p>
        <label htmlFor={lightId} className="grid gap-1">
          Light themes
          <input
            ref={lightInput}
            id={lightId}
            name="light"
            type="file"
            accept=".svg,image/svg+xml"
          />
        </label>
        <label htmlFor={darkId} className="grid gap-1">
          Dark themes (optional; the light file is used when left out)
          <input ref={darkInput} id={darkId} name="dark" type="file" accept=".svg,image/svg+xml" />
        </label>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={busy}>
            Upload mark
          </Button>
          {props.hasMark && (
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => {
                setProblem(null);
                setNotice(null);
                // An earlier upload's failure no longer describes the mark.
                upload.reset();
                remove.mutate(undefined, {
                  onSuccess: () => {
                    setNotice('Mark removed.');
                  },
                });
              }}
            >
              Remove mark
            </Button>
          )}
        </div>
        {problem !== null && (
          <p role="alert" className="m-0 text-danger-text">
            {problem}
          </p>
        )}
        {notice !== null && (
          <p role="status" className="m-0">
            {notice}
          </p>
        )}
        {unexpected !== null && <ErrorBanner error={unexpected} />}
      </form>
    </details>
  );
}
