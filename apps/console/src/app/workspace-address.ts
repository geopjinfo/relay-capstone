import type { MyOrgs, SwitcherOrg, SwitcherWorkspace } from '@relay/contract';

const WORKSPACE_SEARCH = 'in';

export interface WorkspaceMatch {
  org: SwitcherOrg;
  workspace: SwitcherWorkspace;
}

export function workspaceAddress(org: SwitcherOrg, workspace: SwitcherWorkspace): string {
  return `${org.slug}/${workspace.slug}`;
}

export function workspaceAddressForId(orgs: MyOrgs, workspaceId: string): string | null {
  for (const org of orgs.orgs) {
    const workspace = org.workspaces.find((w) => w.id === workspaceId);
    if (workspace !== undefined) return workspaceAddress(org, workspace);
  }
  return null;
}

function hashParts(): { path: string; params: URLSearchParams } {
  const raw = window.location.hash.startsWith('#')
    ? window.location.hash.slice(1)
    : window.location.hash;
  const [path = '', query = ''] = raw.split('?', 2);
  return { path, params: new URLSearchParams(query) };
}

export function workspaceSearchFromLocation(): string | null {
  return hashParts().params.get(WORKSPACE_SEARCH);
}

export function replaceWorkspaceSearch(address: string): void {
  const { path, params } = hashParts();
  if (params.get(WORKSPACE_SEARCH) === address) return;
  params.set(WORKSPACE_SEARCH, address);
  const query = params.toString();
  const url = new URL(window.location.href);
  url.hash = `#${path}${query === '' ? '' : `?${query}`}`;
  window.history.replaceState(window.history.state, '', url);
}

export function findWorkspaceAddress(orgs: MyOrgs, address: string | null): WorkspaceMatch | null {
  if (address === null) return null;
  const [orgSlug, workspaceSlug, extra] = address.split('/');
  if (orgSlug === undefined || workspaceSlug === undefined || extra !== undefined) return null;
  for (const org of orgs.orgs) {
    if (org.slug !== orgSlug) continue;
    const workspace = org.workspaces.find((w) => w.slug === workspaceSlug);
    return workspace === undefined ? null : { org, workspace };
  }
  return null;
}
