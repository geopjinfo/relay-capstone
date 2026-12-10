import { useEffect, useId, useRef, useState, type JSX, type SyntheticEvent } from 'react';
import { buttonClass } from '../components/button.js';
import { TraceMark } from '../components/trace-mark.js';
import { nudge } from '../motion/nudge.js';

/** What the api said about a pasted token: `unknown` when it couldn't be asked. */
export type TokenCheck = 'accepted' | 'refused' | 'unknown';

type CheckState = { token: string; answer: TokenCheck | 'checking' } | null;

const ANSWERS: Record<'checking' | 'accepted' | 'refused', string> = {
  checking: 'Checking the token…',
  accepted: 'The api accepts this token.',
  refused: 'The api refused this token. Check it and paste it again.',
};

/** WCAG 3.3.8: a plain labelled password field, so paste and password managers work (REQ-084). */
export function TokenPage(props: {
  onSubmit: (token: string) => void;
  expired: boolean;
  /** Asks the api about a pasted token before Continue (D-2380); typing is never sent. */
  check?: (token: string, signal: AbortSignal) => Promise<TokenCheck>;
}): JSX.Element {
  const inputId = useId();
  const answerId = useId();
  const [value, setValue] = useState('');
  const [checked, setChecked] = useState<CheckState>(null);
  const field = useRef<HTMLInputElement>(null);
  // Each accepted paste remounts the ring, so the glow plays again.
  const [glows, setGlows] = useState(0);
  const pending = useRef<AbortController | null>(null);
  const pasting = useRef(false);
  useEffect(() => () => pending.current?.abort(), []);

  const submit = (event: SyntheticEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const token = value.trim();
    if (token !== '') props.onSubmit(token);
  };

  const runCheck = (token: string): void => {
    const { check } = props;
    pending.current?.abort();
    if (check === undefined || token === '') return;
    const controller = new AbortController();
    pending.current = controller;
    setChecked({ token, answer: 'checking' });
    void check(token, controller.signal).then((answer) => {
      if (controller.signal.aborted) return;
      setChecked({ token, answer });
      // The words carry the answer; the glow and the shake only repeat it.
      if (answer === 'refused' && field.current !== null) nudge(field.current);
      if (answer === 'accepted') setGlows((n) => n + 1);
    });
  };

  // Only an answer for exactly what the field holds is shown, so an edit drops it.
  const answer = checked !== null && checked.token === value.trim() ? checked.answer : null;
  const shown = answer === null || answer === 'unknown' ? null : answer;
  const refused = shown === 'refused';

  return (
    <main className="grid min-h-dvh place-items-center px-4 py-8 dot-grid">
      <div className="grid w-full max-w-[32.5rem] gap-5">
        <p className="m-0 flex items-center gap-2.5 text-[17px] font-semibold">
          <TraceMark size={26} />
          <span>relay</span>
        </p>
        <div className="grid gap-3.5 rounded-control border border-border bg-surface p-6 shadow-card">
          <h1 className="m-0 text-2xl">Relay console</h1>
          {props.expired && (
            <p role="alert" className="m-0">
              The api refused the token. Enter it again.
            </p>
          )}
          <p className="m-0 text-fg-muted">
            Paste the api&apos;s bearer token. It stays in this tab only and is cleared when the tab
            closes.
          </p>
          <form className="grid gap-3.5" onSubmit={submit}>
            <div className="grid gap-1">
              <label htmlFor={inputId} className="text-sm font-medium">
                API token
              </label>
              <span className="relative grid">
                <input
                  ref={field}
                  id={inputId}
                  name="token"
                  type="password"
                  autoComplete="current-password"
                  required
                  className="min-h-9 rounded-control border border-border-strong bg-surface px-2.5 font-mono text-[13px] aria-[invalid=true]:border-danger-solid"
                  value={value}
                  aria-invalid={refused ? true : undefined}
                  aria-describedby={shown === null ? undefined : answerId}
                  onPaste={(event) => {
                    // The change that follows carries the whole field, wherever the paste landed.
                    // An empty paste brings no change, so it must not mark the next keystroke.
                    pasting.current = event.clipboardData.getData('text') !== '';
                  }}
                  onKeyDown={() => {
                    pasting.current = false;
                  }}
                  onChange={(e) => {
                    setValue(e.target.value);
                    if (pasting.current) {
                      pasting.current = false;
                      runCheck(e.target.value.trim());
                    }
                  }}
                />
                <span
                  key={glows}
                  aria-hidden="true"
                  className={`pointer-events-none absolute inset-0 rounded-control opacity-0 ring-2 ring-success-solid ${glows > 0 ? 'field-glow' : ''}`}
                />
              </span>
              <p
                id={answerId}
                role="status"
                className={`m-0 min-h-5 text-sm ${refused ? 'text-danger-text' : 'text-fg-muted'}`}
              >
                {shown === null ? '' : ANSWERS[shown]}
              </p>
            </div>
            <button type="submit" className={buttonClass('primary', 'w-full')}>
              Continue
            </button>
          </form>
        </div>
      </div>
    </main>
  );
}
