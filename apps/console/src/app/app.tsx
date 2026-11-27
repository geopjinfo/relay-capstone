import type { RunStatus } from '@relay/contract';
import type { JSX } from 'react';

// The screens land in M2 (REQ-028 onward); this proves the build and the contract import.
const SHOWN: readonly RunStatus[] = ['queued', 'running', 'waiting_approval'];

export function App(): JSX.Element {
  return (
    <main>
      <h1>Relay console</h1>
      <p>Tracks runs that are {SHOWN.join(', ')}.</p>
    </main>
  );
}
