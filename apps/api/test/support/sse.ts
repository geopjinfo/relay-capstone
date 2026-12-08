import { RunEventMessage } from '@relay/contract';

/** One server-sent event frame. */
export interface Frame {
  readonly id?: string;
  readonly event: string;
  readonly data: string;
}

/** An open stream: its frames so far, and a way to wait for more. */
export async function openStream(
  base: string,
  headers: Record<string, string>,
  query = '',
): Promise<{
  status: number;
  headers: Headers;
  frames: Frame[];
  done: () => boolean;
  until: (pred: (f: Frame[]) => boolean) => Promise<void>;
  close: () => void;
}> {
  const ctl = new AbortController();
  const res = await fetch(`${base}/events${query}`, { headers, signal: ctl.signal });
  const frames: Frame[] = [];
  let ended = false;
  if (res.status === 200 && res.body !== null) {
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let text = '';
    void (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          text += value;
          let cut = text.indexOf('\n\n');
          while (cut >= 0) {
            const block = text.slice(0, cut);
            text = text.slice(cut + 2);
            const field = (name: string) =>
              block
                .split('\n')
                .find((l) => l.startsWith(`${name}: `))
                ?.slice(name.length + 2);
            const event = field('event');
            if (event !== undefined) {
              const id = field('id');
              frames.push({
                event,
                data: field('data') ?? '',
                ...(id === undefined ? {} : { id }),
              });
            }
            cut = text.indexOf('\n\n');
          }
        }
      } catch {
        // aborted
      }
      ended = true;
    })();
  } else {
    ended = true;
  }
  return {
    status: res.status,
    headers: res.headers,
    frames,
    done: () => ended,
    until: async (pred) => {
      const deadline = Date.now() + 30_000;
      while (!pred(frames)) {
        if (Date.now() > deadline) throw new Error(`stream frames: ${JSON.stringify(frames)}`);
        await new Promise((r) => setTimeout(r, 25));
      }
    },
    close: () => {
      ctl.abort();
    },
  };
}

export const runsOf = (frames: Frame[]) =>
  frames.filter((f) => f.event === 'run').map((f) => RunEventMessage.parse(JSON.parse(f.data)));
