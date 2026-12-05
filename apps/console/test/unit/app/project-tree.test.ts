import type { Project } from '@relay/contract';
import { describe, expect, it } from 'vitest';
import { parentChoices, projectPath, projectRows } from '../../../src/app/project-tree.js';
import { projectChange } from '../../../src/routes/projects-page.js';

const project = (id: string, parent: string | null, is_default = false): Project => ({
  id: `prj_${id}`,
  workspace_id: 'ws_default',
  name: id,
  parent_id: parent === null ? null : `prj_${parent}`,
  is_default,
});

// default; a > b > c > d; e
const tree = [
  project('default', null, true),
  project('a', null),
  project('b', 'a'),
  project('c', 'b'),
  project('d', 'c'),
  project('e', null),
];

describe('REQ-451: the console project tree', () => {
  it('REQ-451: lists projects in tree order with their level', () => {
    expect(projectRows(tree).map(({ project: p, level }) => `${p.name}:${String(level)}`)).toEqual([
      'default:1',
      'a:1',
      'b:2',
      'c:3',
      'd:4',
      'e:1',
    ]);
  });

  it('REQ-451: a project whose parent is not in the list shows at the top level', () => {
    expect(projectRows([project('x', 'gone')]).map((r) => r.level)).toEqual([1]);
  });

  it('REQ-451: offers no parent that is the project, one of its own, or too deep', () => {
    const names = (moving: string | null) =>
      parentChoices(tree, moving === null ? null : `prj_${moving}`).map((r) => r.project.name);
    // A new project fits under anything up to level 4.
    expect(names(null)).toEqual(['default', 'a', 'b', 'c', 'd', 'e']);
    // b's subtree is three levels (b, c, d), so its parent must sit at level 2 or above.
    expect(names('b')).toEqual(['default', 'a', 'e']);
    // e is a single level, so it fits under d at level 4, giving five.
    expect(names('e')).toEqual(['default', 'a', 'b', 'c', 'd']);
  });

  it('REQ-451: builds the breadcrumb path from the top level down', () => {
    expect(projectPath(tree, 'prj_c').map((p) => p.name)).toEqual(['a', 'b', 'c']);
  });

  it('REQ-451: a save sends only what changed, so a rename never moves', () => {
    const b = project('b', 'a');
    expect(projectChange(b, ' Billing ', 'prj_a')).toEqual({ name: 'Billing' });
    expect(projectChange(b, 'b', '')).toEqual({ parent_id: null });
    expect(projectChange(b, 'b', 'prj_e')).toEqual({ parent_id: 'prj_e' });
    expect(projectChange(b, 'b', 'prj_a')).toEqual({});
  });
});
