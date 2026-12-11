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

// The query after the first `?` of the hash, split into its raw `name=value` pairs, so a rewrite
// changes only the `in` pair and leaves the others exactly as written.
function hashParts(): { path: string; pairs: string[] } {
  const raw = window.location.hash.replace(/^#/, '');
  const at = raw.indexOf('?');
  if (at < 0) return { path: raw, pairs: [] };
  return {
    path: raw.slice(0, at),
    pairs: raw
      .slice(at + 1)
      .split('&')
      .filter((p) => p !== ''),
  };
}

const isWorkspacePair = (pair: string): boolean => pair.split('=', 1)[0] === WORKSPACE_SEARCH;

export function workspaceSearchFromLocation(): string | null {
  const pair = hashParts().pairs.find(isWorkspacePair);
  if (pair === undefined) return null;
  try {
    return decodeURIComponent(pair.slice(WORKSPACE_SEARCH.length + 1).replace(/\+/g, ' '));
  } catch {
    // A mangled escape names no workspace.
    return null;
  }
}

export function replaceWorkspaceSearch(address: string): void {
  if (workspaceSearchFromLocation() === address) return;
  const { path, pairs } = hashParts();
  // Slugs are [a-z0-9-], so only the separator needs to read plainly.
  const value = encodeURIComponent(address).replace(/%2F/g, '/');
  const kept = pairs.filter((p) => !isWorkspacePair(p));
  const url = new URL(window.location.href);
  url.hash = `#${path}?${[...kept, `${WORKSPACE_SEARCH}=${value}`].join('&')}`;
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
