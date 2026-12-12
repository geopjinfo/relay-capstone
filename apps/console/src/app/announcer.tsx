import { createContext, use, useEffect, useRef, useState, type JSX, type ReactNode } from 'react';

/**
 * Says `message` through the one polite live region; `key` groups what it is about. With
 * `now`, the message is a direct answer to the person's own action, so it skips the gap.
 */
export type Announce = (key: string, message: string, options?: { now?: boolean }) => void;

/** At most one announcement per key in this window, so a fast run can't flood a reader. */
export const ANNOUNCE_GAP_MS = 5000;

const AnnounceContext = createContext<Announce | null>(null);

const nothing: Announce = () => undefined;

/**
 * The console's single aria-live region for polled changes (REQ-253a). Per key, the first
 * message is said at once and later ones within the gap wait for it to pass; only the newest
 * waiting message is said, since an older one is already out of date.
 */
export function AnnouncerProvider(props: { children: ReactNode }): JSX.Element {
  const [message, setMessage] = useState('');
  const lastSaid = useRef(new Map<string, number>());
  const waiting = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const [announce] = useState(() => {
    const fn: Announce = (key, text, options) => {
      const pending = waiting.current.get(key);
      if (pending !== undefined) clearTimeout(pending);
      const say = (): void => {
        waiting.current.delete(key);
        lastSaid.current.set(key, Date.now());
        // A repeat of the same words changes nothing in the DOM, so it gets a trailing space.
        setMessage((current) => (current === text ? `${text}\u00a0` : text));
      };
      const last = lastSaid.current.get(key);
      const wait =
        last === undefined || options?.now === true ? 0 : last + ANNOUNCE_GAP_MS - Date.now();
      if (wait <= 0) say();
      else waiting.current.set(key, setTimeout(say, wait));
    };
    return fn;
  });
  useEffect(() => {
    const timers = waiting.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);
  return (
    <AnnounceContext value={announce}>
      {props.children}
      <p aria-live="polite" aria-atomic="true" className="visually-hidden">
        {message}
      </p>
    </AnnounceContext>
  );
}

/** The announcer, or a no-op where none is mounted (a token tab, whose v1 pages keep their own). */
export function useAnnounce(): Announce {
  return use(AnnounceContext) ?? nothing;
}

/**
 * Announces `message(value)` under `key` whenever `value` changes after the first time it is
 * known. The page already shows the first value, so only changes are said. Callers pass
 * undefined until their query has fetched since mount, so a stale cached value shown on
 * arrival isn't taken as the baseline and its refresh isn't announced as news.
 */
export function useAnnounceChange<T>(
  key: string,
  value: T | undefined,
  message: (value: T, previous: T) => string | null,
): void {
  const announce = useAnnounce();
  const previous = useRef<T | undefined>(undefined);
  const describe = useRef(message);
  useEffect(() => {
    describe.current = message;
  });
  useEffect(() => {
    if (value === undefined) return;
    const was = previous.current;
    previous.current = value;
    if (was === undefined || Object.is(was, value)) return;
    const text = describe.current(value, was);
    if (text !== null) announce(key, text);
  }, [announce, key, value]);
}
