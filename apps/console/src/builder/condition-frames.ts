import type { WorkflowDefinition } from '@relay/contract';
import { conditionGroupOf, type Join } from './condition-group.js';

/** A card's box on the canvas, in flow coordinates. */
export interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface ConditionFrame extends Box {
  readonly join: Join;
  /** Stable across moves and edits elsewhere: the join and the group's first member. */
  readonly key: string;
  /** The group's size, drawn or not. */
  readonly count: number;
  /** The members that have a box, in run order. */
  readonly ids: readonly string[];
}

/** How far a frame sits outside the union of its cards (REQ-320). */
export const FRAME_PAD = 12;

/**
 * One frame per AND/OR group of two or more conditions (REQ-320, D-2981), around the boxes in
 * `positions`. A member with no box (not drawn) is left out; with fewer than two drawn there is no frame.
 */
export function conditionGroupFrames(
  definition: WorkflowDefinition,
  positions: ReadonlyMap<string, Box>,
): ConditionFrame[] {
  const done = new Set<string>();
  const frames: ConditionFrame[] = [];
  for (const node of definition.nodes) {
    if (node.type !== 'condition' || done.has(node.id)) continue;
    const group = conditionGroupOf(definition, node.id);
    for (const id of group.ids) done.add(id);
    if (group.join === null || group.ids.length < 2) continue;
    const boxes = group.ids.flatMap((id) => {
      const box = positions.get(id);
      return box === undefined ? [] : [{ id, box }];
    });
    if (boxes.length < 2) continue;
    const left = Math.min(...boxes.map((b) => b.box.x)) - FRAME_PAD;
    const top = Math.min(...boxes.map((b) => b.box.y)) - FRAME_PAD;
    const right = Math.max(...boxes.map((b) => b.box.x + b.box.width)) + FRAME_PAD;
    const bottom = Math.max(...boxes.map((b) => b.box.y + b.box.height)) + FRAME_PAD;
    frames.push({
      join: group.join,
      key: `${group.join}:${group.ids[0] ?? ''}`,
      count: group.ids.length,
      ids: boxes.map((b) => b.id),
      x: left,
      y: top,
      width: right - left,
      height: bottom - top,
    });
  }
  return frames;
}

const joinWord = (join: Join): string => (join === 'and' ? 'AND' : 'OR');

/** The frame's label. */
export const frameLabel = (f: Pick<ConditionFrame, 'join' | 'count'>): string =>
  `${joinWord(f.join)} group · ${String(f.count)}`;

/** The words each member card adds to its accessible description. */
export const frameDescription = (f: Pick<ConditionFrame, 'join' | 'count'>): string =>
  `in an ${joinWord(f.join)} group of ${String(f.count)}`;
