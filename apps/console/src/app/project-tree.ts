import type { Project } from '@relay/contract';

/** The api's limit (REQ-451, D-1180): a project at the root is level 1, and none sits below 5. */
export const PROJECT_MAX_DEPTH = 5;

export interface ProjectRow {
  project: Project;
  /** 1 at the root. */
  level: number;
}

/** Each project's direct projects, keyed by parent id; null holds the top level. */
export function childrenOf(projects: readonly Project[]): Map<string | null, Project[]> {
  const ids = new Set(projects.map((p) => p.id));
  const children = new Map<string | null, Project[]>();
  for (const project of projects) {
    // A parent the list doesn't hold would hide the project, so it shows at the root instead.
    const parent =
      project.parent_id !== null && ids.has(project.parent_id) ? project.parent_id : null;
    const siblings = children.get(parent) ?? [];
    siblings.push(project);
    children.set(parent, siblings);
  }
  return children;
}

/** Every project in tree order, each after its parent, siblings in the api's order. */
export function projectRows(projects: readonly Project[]): ProjectRow[] {
  const children = childrenOf(projects);
  const rows: ProjectRow[] = [];
  const seen = new Set<string>();
  const visit = (parent: string | null, level: number): void => {
    for (const project of children.get(parent) ?? []) {
      // The database refuses loops; this only keeps a bad reply from hanging the page.
      if (seen.has(project.id)) continue;
      seen.add(project.id);
      rows.push({ project, level });
      visit(project.id, level + 1);
    }
  };
  visit(null, 1);
  return rows;
}

/** The project and every project under it. */
export function subtreeIds(projects: readonly Project[], id: string): Set<string> {
  const children = childrenOf(projects);
  const ids = new Set<string>();
  const stack = [id];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    if (ids.has(next)) continue;
    ids.add(next);
    for (const child of children.get(next) ?? []) stack.push(child.id);
  }
  return ids;
}

/** Levels from the project down to its deepest project: 1 for a project with none. */
function height(projects: readonly Project[], id: string): number {
  const children = childrenOf(projects);
  const walk = (current: string, seen: Set<string>): number => {
    if (seen.has(current)) return 0;
    seen.add(current);
    let deepest = 0;
    for (const child of children.get(current) ?? [])
      deepest = Math.max(deepest, walk(child.id, seen));
    return deepest + 1;
  };
  return walk(id, new Set());
}

/**
 * The projects a project (or a new one, when `movingId` is null) can go under: not itself, not one
 * of its own, and not so deep that the tree would pass five levels. The api checks again.
 */
export function parentChoices(projects: readonly Project[], movingId: string | null): ProjectRow[] {
  const own = movingId === null ? new Set<string>() : subtreeIds(projects, movingId);
  const levels = movingId === null ? 1 : height(projects, movingId);
  return projectRows(projects).filter(
    ({ project, level }) => !own.has(project.id) && level + levels <= PROJECT_MAX_DEPTH,
  );
}

/** The path from the root down to the project, for a breadcrumb. */
export function projectPath(projects: readonly Project[], id: string): Project[] {
  const byId = new Map(projects.map((p) => [p.id, p]));
  const path: Project[] = [];
  for (let current = byId.get(id); current !== undefined;) {
    if (path.includes(current)) break;
    path.unshift(current);
    current = current.parent_id === null ? undefined : byId.get(current.parent_id);
  }
  return path;
}
