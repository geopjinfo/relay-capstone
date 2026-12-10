import { Menu } from '@base-ui/react/menu';
import { useRouter } from '@tanstack/react-router';
import { useState, type JSX } from 'react';
import {
  currentSpace,
  useActiveWorkspace,
  useCreateOrg,
  useCreateWorkspace,
  useEnterWorkspace,
  useMyOrgs,
} from '../hooks/use-org-settings.js';
import { CreateSpaceDialog } from '../routes/org/create-space-dialog.js';
import { buttonClass } from './button.js';
import { ErrorBanner } from './error-banner.js';

const ITEM =
  'flex cursor-pointer items-center gap-2 rounded-control px-2 py-1 text-fg no-underline data-highlighted:bg-hover';
const LABEL = 'label-caps px-2 pt-2 pb-1 text-fg-muted';

/**
 * The header's org and workspace menu (REQ-731): every org the user is in with its active
 * workspaces, the current one checked, and create entries where the user may create. Picking a
 * workspace makes this tab send it with every call and reloads what the pages show. Hidden
 * when the api has no `/me/orgs` (single mode before v3).
 */
export function OrgSwitcher(): JSX.Element | null {
  const switchTo = useEnterWorkspace();
  const router = useRouter();
  const orgs = useMyOrgs();
  const active = useActiveWorkspace();
  const [creating, setCreating] = useState<'org' | 'workspace' | null>(null);
  const here = orgs.data ? currentSpace(orgs.data, active) : null;
  const createWorkspace = useCreateWorkspace(here?.org.slug ?? null);
  const createOrg = useCreateOrg();

  if (!orgs.data || here === null || switchTo === null) return null;
  const data = orgs.data;

  const enter = (workspaceId: string): void => {
    if (workspaceId === here.workspace?.id && active !== null) return;
    switchTo(workspaceId);
    // The overview is the one page sure to exist in the new workspace.
    void router.navigate({ to: '/' });
  };
  const canAddWorkspace = here.org.role === 'owner' || here.org.role === 'admin';
  const label = here.workspace ? `${here.org.name} / ${here.workspace.name}` : here.org.name;
  const createError = createWorkspace.error ?? createOrg.error;

  return (
    <>
      <Menu.Root modal={false}>
        <Menu.Trigger className={buttonClass('secondary', 'max-w-72 truncate text-left')}>
          <span className="sr-only">Organization and workspace: </span>
          {label}
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Positioner align="start" sideOffset={4} className="z-20">
            <Menu.Popup className="max-h-[70vh] max-w-[calc(100vw-2rem)] overflow-auto rounded-control border border-border-strong bg-surface p-1 text-sm shadow-popover">
              <Menu.RadioGroup
                value={here.workspace?.id ?? ''}
                onValueChange={(value: unknown) => {
                  if (typeof value === 'string') enter(value);
                }}
              >
                {data.orgs.map((org) => (
                  <Menu.Group key={org.id}>
                    <Menu.GroupLabel className={LABEL}>
                      {org.name}
                      {org.personal && ' (personal)'}
                    </Menu.GroupLabel>
                    {org.workspaces
                      .filter((w) => !w.archived)
                      .map((w) => (
                        <Menu.RadioItem key={w.id} value={w.id} className={ITEM} closeOnClick>
                          <span className="w-4" aria-hidden="true">
                            <Menu.RadioItemIndicator>✓</Menu.RadioItemIndicator>
                          </span>
                          {w.name}
                        </Menu.RadioItem>
                      ))}
                  </Menu.Group>
                ))}
              </Menu.RadioGroup>
              {(canAddWorkspace || data.can_create_org) && (
                <Menu.Separator className="my-1 border-t border-border" />
              )}
              {canAddWorkspace && (
                <Menu.Item
                  className={ITEM}
                  onClick={() => {
                    setCreating('workspace');
                  }}
                >
                  New workspace in {here.org.name}
                </Menu.Item>
              )}
              {data.can_create_org && (
                <Menu.Item
                  className={ITEM}
                  onClick={() => {
                    setCreating('org');
                  }}
                >
                  New organization
                </Menu.Item>
              )}
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>
      {creating !== null && (
        <CreateSpaceDialog
          kind={creating}
          open
          orgSlug={creating === 'workspace' ? here.org.slug : null}
          busy={createWorkspace.isPending || createOrg.isPending}
          onCancel={() => {
            setCreating(null);
          }}
          onCreate={(body) => {
            if (creating === 'workspace') {
              createWorkspace.mutate(body, {
                onSuccess: (made) => {
                  setCreating(null);
                  enter(made.id);
                },
              });
              return;
            }
            createOrg.mutate(body, {
              onSuccess: () => {
                void orgs.refetch().then((fresh) => {
                  const org = fresh.data?.orgs.find((o) => o.slug === body.slug);
                  const first = org?.workspaces.find((w) => !w.archived);
                  setCreating(null);
                  if (first) enter(first.id);
                });
              },
            });
          }}
        />
      )}
      {createError !== null && creating === null && <ErrorBanner error={createError} />}
    </>
  );
}
