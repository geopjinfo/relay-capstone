import { useEffect, useRef, useState, type JSX } from 'react';
import type { SampleCaptureOpened } from '@relay/contract';
import { Button } from '../components/button.js';
import { CopyButton } from '../components/copy-button.js';
import { useSampleCapture } from './use-test-data.js';

const SMALL = 'px-2! py-0.5! text-xs';
const quote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;

/** The curl a person can paste to try the address; a real sender is pointed at the URL instead. */
export function captureCurl(url: string): string {
  return `curl -X POST ${quote(url)} -H 'Content-Type: application/json' -d '{"example": true}'`;
}

const clock = (iso: string): string =>
  new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

/**
 * "Capture from a real request" (REQ-336): opens a single-use address for ten minutes, shows it
 * once with a curl to try it, and asks every two seconds whether its request came. A captured
 * request becomes a saved sample and is handed to the panel; the address is never shown again.
 */
export function CaptureSample(props: {
  workflowId: string;
  /** What to call the sample; the panel's sample name, or a default. */
  name: string;
  onCaptured: (sampleId: string) => void;
  onError: (error: unknown) => void;
  /** The api's origin; the page's own by default, since the api serves the console. */
  origin?: string;
}): JSX.Element {
  const { workflowId, onCaptured, onError } = props;
  const [opened, setOpened] = useState<SampleCaptureOpened | null>(null);
  const [opening, setOpening] = useState(false);
  const capture = useSampleCapture(workflowId, opened);
  const status = capture.status;
  const state = status.data?.status ?? (opened === null ? null : 'waiting');
  const sampleId = status.data?.sample_id ?? null;
  // Hand the sample over once, however many renders see it captured.
  const handed = useRef<string | null>(null);
  useEffect(() => {
    if (sampleId === null || handed.current === sampleId) return;
    handed.current = sampleId;
    onCaptured(sampleId);
  }, [sampleId, onCaptured]);
  const open = (): void => {
    if (opening) return;
    setOpening(true);
    capture
      .open(props.name)
      .then(setOpened, onError)
      .finally(() => {
        setOpening(false);
      });
  };
  const url = opened === null ? '' : `${props.origin ?? window.location.origin}${opened.path}`;
  return (
    <div className="grid gap-2">
      {state !== 'waiting' && (
        <Button
          variant="secondary"
          className={`${SMALL} justify-self-start`}
          aria-disabled={opening}
          onClick={open}
        >
          {state === null ? 'Capture from a real request' : 'Capture another request'}
        </Button>
      )}
      {opened !== null && state === 'waiting' && (
        <div role="group" aria-label="Capture address" className="grid gap-1 text-sm">
          <p className="m-0">
            {`Send one JSON request to this address before ${clock(opened.expires_at)}. It becomes the sample "${opened.name}" and starts no run. The address works once and is shown only now.`}
          </p>
          <span className="flex items-center gap-1">
            <code className="break-all font-mono text-xs">{url}</code>
            <CopyButton value={url} label="Copy the capture address" />
          </span>
          <span className="flex items-center gap-1">
            <code className="break-all font-mono text-xs">{captureCurl(url)}</code>
            <CopyButton value={captureCurl(url)} label="Copy the curl command" />
          </span>
          <Button
            variant="secondary"
            className={`${SMALL} justify-self-start`}
            onClick={() => {
              setOpened(null);
            }}
          >
            Stop waiting
          </Button>
        </div>
      )}
      <p aria-live="polite" className="m-0 min-h-5 text-sm">
        {state === 'waiting'
          ? 'Waiting for the request…'
          : state === 'captured'
            ? `Captured "${opened?.name ?? ''}". It is saved and loaded as the trigger body.`
            : state === 'expired'
              ? 'The address expired without a request. Capture again to get a new one.'
              : ''}
      </p>
      {status.isError && (
        <p className="m-0 text-sm text-fg-muted">
          {"Couldn't check the capture. Its sample will still be saved if the request comes."}
        </p>
      )}
    </div>
  );
}
