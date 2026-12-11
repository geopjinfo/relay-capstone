import { Toast } from '@base-ui/react/toast';

/*
 * The toast stack's view loads after first paint (REQ-244), so callers go through this small
 * eager module. Base UI's Provider subscribes to the manager in an effect, and anything emitted
 * before that is lost, so calls wait in a queue until the view reports it is mounted.
 */

export const toastManager = Toast.createToastManager();

type AddOptions = Parameters<typeof toastManager.add>[0];

let ready = false;
const queue: (() => void)[] = [];
const open = new Set<string>();

function run(op: () => void): void {
  if (ready) op();
  else queue.push(op);
}

/** Shows a toast and returns its id; before the view is mounted it is queued, not lost. */
export function addToast(options: AddOptions): string {
  const id = options.id ?? crypto.randomUUID();
  open.add(id);
  const onRemove = options.onRemove;
  run(() => {
    toastManager.add({
      ...options,
      id,
      // A toast that times out or is dismissed in the view leaves the open set too.
      onRemove: () => {
        open.delete(id);
        onRemove?.();
      },
    });
  });
  return id;
}

/** Closes a toast by id; an id already gone is ignored. */
export function closeToast(id: string): void {
  open.delete(id);
  run(() => {
    toastManager.close(id);
  });
}

/** Closes every toast raised and not yet closed through this module. */
export function closeAllToasts(): void {
  for (const id of [...open]) closeToast(id);
}

/** Called by the lazy view once its Provider has subscribed; replays queued calls in order. */
export function markToasterReady(): void {
  ready = true;
  for (const op of queue.splice(0)) op();
}
