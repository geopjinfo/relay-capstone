import { AlertDialog } from '@base-ui/react/alert-dialog';
import type { SwitcherOrg, SwitcherWorkspace } from '@relay/contract';
import type { JSX } from 'react';
import type { WorkspaceMatch } from '../app/workspace-address.js';
import { buttonClass } from './button.js';

/** Asks before a link to another workspace moves this tab there (REQ-731, D-2500). */
export function WorkspaceLinkDialog(props: {
  linked: WorkspaceMatch | null;
  current: { org: SwitcherOrg; workspace: SwitcherWorkspace };
  onSwitch: () => void;
  onStay: () => void;
}): JSX.Element {
  const reachable = props.linked !== null && !props.linked.workspace.archived;
  const workspaceName = props.linked?.workspace.name ?? 'another workspace';
  const orgName = props.linked?.org.name ?? 'another organization';
  return (
    <AlertDialog.Root
      open
      onOpenChange={(open) => {
        if (!open) props.onStay();
      }}
    >
      <AlertDialog.Portal>
        <AlertDialog.Backdrop className="fixed inset-0 scrim scrim-fade" />
        <AlertDialog.Popup
          finalFocus={false}
          className="overlay-spring fixed top-1/2 left-1/2 grid max-h-[calc(100vh-2rem)] w-[32rem] max-w-[calc(100vw-2rem)] -translate-x-1/2 -translate-y-1/2 gap-3 overflow-y-auto rounded-dialog border border-border-strong bg-surface p-4 text-fg"
        >
          <AlertDialog.Title className="m-0 text-base">Open this workspace?</AlertDialog.Title>
          <AlertDialog.Description className="m-0 text-sm text-fg-muted">
            This link is for {workspaceName} in {orgName}. You're in {props.current.workspace.name}.
          </AlertDialog.Description>
          {!reachable && (
            <p role="alert" className="m-0 text-sm text-danger-text">
              You don't have access to that workspace.
            </p>
          )}
          <div className="flex justify-end gap-2">
            {reachable && (
              <button
                autoFocus
                type="button"
                className={buttonClass('primary')}
                onClick={props.onSwitch}
              >
                Switch
              </button>
            )}
            <AlertDialog.Close autoFocus={!reachable} className={buttonClass('secondary')}>
              Stay here
            </AlertDialog.Close>
          </div>
        </AlertDialog.Popup>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
