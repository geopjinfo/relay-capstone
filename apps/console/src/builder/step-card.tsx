import { createContext, useContext, useEffect, useRef, type JSX } from 'react';
import { Handle, Position, useReactFlow, useStoreApi, type NodeProps } from '@xyflow/react';
import { Badge } from '../components/badge.js';
import { Button } from '../components/button.js';
import { StatusChip } from '../components/status-chip.js';
import { plainText } from '@relay/contract/narrate';
import { nudge } from '../motion/nudge.js';
import { TestCardLine, TestRunContext } from './test-run-overlay.js';
import { IntegrationMark } from '../components/integration-mark.js';
import { useStepMarkFiles } from './imported-marks.js';
import { CardHead, CategoryContext, CategoryMark } from './categories.js';
import { branchKey, groupFoldKey, type Branch } from './collapse.js';
import { BACK_IN, BACK_OUT, countLabel, type StepNode } from './graph-model.js';
import { DraftedContext } from './drafted-steps.js';
import { IdempotencyBadge, IdempotencyContext } from './idempotency-badge.js';
import { CARD, type FlowDirection } from './layout.js';

/** How a card links to a step on a run. Null on a workflow's graph, where there's no step. */
export const StepHrefContext = createContext<((seq: number) => string) | null>(null);

type FoldAction = 'Collapse' | 'Expand';

export interface FoldControls {
  isPointerPressed(): boolean;
  toggle(key: string, action: FoldAction, keyboard: boolean): void;
  restoreFocus(key: string, action: FoldAction, button: HTMLButtonElement | null): void;
}

/** Which way the graph reads (D-2358); the handles move to the sides links enter and leave by. */
export const DirectionContext = createContext<FlowDirection>('TB');

const SIDES = {
  TB: { in: Position.Top, out: Position.Bottom, back: Position.Right },
  LR: { in: Position.Left, out: Position.Right, back: Position.Bottom },
} as const;

/** Collapses or expands a condition's branch in the builder. Null where nothing collapses. */
export const FoldContext = createContext<FoldControls | null>(null);

/** Puts a removed step back into the draft, from its ghost on a version diff (REQ-325). */
export const RestoreContext = createContext<((id: string) => void) | null>(null);

// `nodrag` and `nopan` so pressing one neither drags the card nor pans the canvas.
const FOLD_BUTTON = 'nodrag nopan px-1.5! py-0! text-xs';

// React Flow turns the pointer off on a card it can't select or drag (a chip, a read-only card);
// its button takes it back through CSSOM, as the graph's other styles do, so CSP needs no inline style.
const takePointer = (button: HTMLButtonElement | null): void => {
  button?.style.setProperty('pointer-events', 'all');
};

// The node acts on Enter, Space, the arrows and Escape (select, move, deselect); a button inside
// it shouldn't trigger those. Only the builder's Ctrl+K and ? go on to the editor (REQ-514).
const keepKeys = (e: {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  stopPropagation: () => void;
}): void => {
  if (e.key === '?' || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k')) return;
  e.stopPropagation();
};

const BASE =
  'graph-card grid h-full w-full content-start gap-1 rounded-control border bg-surface px-3 py-2 text-left text-sm shadow-card';

// The card is a fixed size, so it shows the first few and counts the rest.
const SHOWN_ANSWERS = 3;
const DIFF_WORDS = { added: 'Added', removed: 'Removed', changed: 'Changed' } as const;

function AnswerChips(props: { answers: readonly string[] }): JSX.Element {
  const shown = props.answers.slice(0, SHOWN_ANSWERS);
  const more = props.answers.length - shown.length;
  return (
    <ul
      aria-label="Answers"
      className="m-0 flex min-w-0 list-none gap-1 overflow-hidden p-0 text-xs"
      title={plainText(props.answers.join(', '))}
    >
      {shown.map((key) => (
        <li key={key} className="truncate rounded-full border px-1.5 font-mono">
          {plainText(key)}
        </li>
      ))}
      {more > 0 && <li className="shrink-0 text-fg-muted">{`+${String(more)} more`}</li>}
    </ul>
  );
}

/** One card on the canvas: what the node is, and on a run, how its latest step went. */
export function StepCard(props: NodeProps<StepNode>): JSX.Element {
  const { data } = props;
  const stepHref = useContext(StepHrefContext);
  const fold = useContext(FoldContext);
  const categoryOf = useContext(CategoryContext);
  const side = SIDES[useContext(DirectionContext)];
  const badges = useContext(IdempotencyContext);
  const draftedSteps = useContext(DraftedContext);
  const testRun = useContext(TestRunContext);
  const restore = useContext(RestoreContext);
  const markFiles = useStepMarkFiles(data.type, data.vendor);
  const visit = data.visit;
  const status = visit?.status;
  const card = useRef<HTMLDivElement>(null);
  const lastStatus = useRef<string | undefined>(undefined);
  useEffect(() => {
    // One nudge as a step turns failed, never a loop: the red edge and chip carry it after.
    const was = lastStatus.current;
    lastStatus.current = status;
    if (status === 'failed' && was !== 'failed' && card.current !== null) nudge(card.current);
  }, [status]);
  const flow = useReactFlow();
  // Read on focus only, so panning and zooming don't re-render every card.
  const store = useStoreApi();
  // React Flow pans to a focused card. Do the same for its links and buttons.
  const showCard = (): void => {
    const width = props.width ?? CARD.width;
    const height = props.height ?? CARD.height;
    const pane = store.getState();
    const { x, y, zoom } = flow.getViewport();
    const left = props.positionAbsoluteX * zoom + x;
    const top = props.positionAbsoluteY * zoom + y;
    const inside =
      left >= 0 &&
      top >= 0 &&
      left + width * zoom <= pane.width &&
      top + height * zoom <= pane.height;
    if (!inside)
      void flow.setCenter(
        props.positionAbsoluteX + width / 2,
        props.positionAbsoluteY + height / 2,
        {
          zoom,
        },
      );
  };
  const branchControl = (
    condition: string,
    branch: Branch,
    name: string,
    steps?: number,
  ): JSX.Element => {
    const key = branchKey(condition, branch);
    const action = steps === undefined ? 'Expand' : 'Collapse';
    const count = steps === undefined ? '' : `, ${String(steps)} ${steps === 1 ? 'step' : 'steps'}`;
    return (
      <Button
        key={key}
        ref={(button) => {
          takePointer(button);
          fold?.restoreFocus(key, action, button);
        }}
        variant="secondary"
        className={FOLD_BUTTON}
        aria-label={`${action} ${branch} branch of ${name}${count}`}
        // Only the card holding the canvas's tab stop puts its buttons in the Tab order (REQ-326).
        {...(data.inTabOrder === false ? { tabIndex: -1 } : {})}
        onFocus={(event) => {
          if (fold?.isPointerPressed() === false && event.currentTarget.matches(':focus-visible'))
            showCard();
        }}
        onKeyDown={keepKeys}
        onClick={(event) => {
          fold?.toggle(key, action, event.detail === 0);
        }}
      >
        {action === 'Expand' ? action : `${action} ${branch}`}
      </Button>
    );
  };
  if (data.kind === 'end') {
    return (
      <div className="graph-pill flex h-full w-full items-center justify-center rounded-full border text-xs">
        <Handle type="target" position={side.in} isConnectable={false} />
        End
      </div>
    );
  }
  if (data.kind === 'stop') {
    return (
      <div className="graph-pill graph-stop flex h-full w-full items-center justify-center rounded-full border border-dashed text-xs">
        <Handle type="target" position={side.in} isConnectable={false} />
        Run stops
      </div>
    );
  }
  if (data.kind === 'collapsed' && data.group !== undefined) {
    const key = groupFoldKey(data.of ?? '');
    return (
      <div className="graph-chip flex h-full w-full items-center justify-between gap-2 rounded-control border border-dashed px-3 text-xs">
        <Handle type="target" position={side.in} isConnectable={false} />
        <span className="min-w-0 truncate">{`${data.group}, folded: ${data.label}`}</span>
        {fold !== null && (
          <Button
            ref={takePointer}
            variant="secondary"
            className={FOLD_BUTTON}
            aria-label={`Expand group ${data.group}, ${data.label}`}
            {...(data.inTabOrder === false ? { tabIndex: -1 } : {})}
            onFocus={(event) => {
              if (!fold.isPointerPressed() && event.currentTarget.matches(':focus-visible'))
                showCard();
            }}
            onKeyDown={keepKeys}
            onClick={(event) => {
              fold.toggle(key, 'Expand', event.detail === 0);
            }}
          >
            Expand
          </Button>
        )}
        <Handle id={BACK_IN} type="target" position={side.back} isConnectable={false} />
        <Handle type="source" position={side.out} isConnectable={false} />
        <Handle id={BACK_OUT} type="source" position={side.back} isConnectable={false} />
      </div>
    );
  }
  if (data.kind === 'collapsed') {
    const condition = data.of ?? '';
    const branch = data.branch ?? 'Yes';
    return (
      <div className="graph-chip flex h-full w-full items-center justify-between gap-2 rounded-control border border-dashed px-3 text-xs">
        <Handle type="target" position={side.in} isConnectable={false} />
        <span>{data.label}</span>
        {fold !== null && branchControl(condition, branch, data.after ?? '')}
        <Handle id={BACK_IN} type="target" position={side.back} isConnectable={false} />
        <Handle type="source" position={side.out} isConnectable={false} />
        <Handle id={BACK_OUT} type="source" position={side.back} isConnectable={false} />
      </div>
    );
  }
  // Only steps carry a category on the card; the trigger shows its icon beside its word.
  const category =
    data.kind === 'step' && categoryOf !== null && data.type !== null
      ? categoryOf(data.type)
      : null;
  const badge = data.kind === 'step' ? badges?.get(props.id) : undefined;
  const drafted = data.kind === 'step' && draftedSteps.has(props.id);
  // A builder test run says what each step would do in its own words (REQ-517).
  const test =
    data.kind === 'step' && data.duplicate !== true ? testRun?.steps.get(props.id) : undefined;
  const foldable =
    fold === null
      ? []
      : (['Yes', 'No'] as const).flatMap((branch) => {
          const steps = data.foldable?.[branch];
          return steps === undefined ? [] : [{ branch, steps }];
        });
  return (
    <div
      ref={card}
      className={BASE}
      data-kind={data.kind}
      data-status={visit === undefined ? undefined : (visit?.status ?? 'not_reached')}
      data-halo={status === 'waiting' && data.type === 'approval' ? 'true' : undefined}
      data-current={data.current ? 'true' : undefined}
      data-on-path={data.onPath === true ? 'true' : undefined}
      data-diff={data.diff}
    >
      {data.kind !== 'trigger' && <Handle type="target" position={side.in} isConnectable={false} />}
      {categoryOf !== null && (data.kind === 'step' || data.kind === 'trigger') ? (
        // The builder's card reads as the app preview's: tile, category, name (D-2356).
        <CardHead
          category={data.kind === 'trigger' ? 'trigger' : category}
          kicker={
            data.kind === 'trigger'
              ? null
              : data.name === undefined
                ? data.type
                : `${data.label} · ${data.type ?? ''}`
          }
          title={data.name ?? data.label}
          mono={data.kind === 'step' && data.name === undefined}
          {...(data.vendor === undefined
            ? {}
            : { mark: <IntegrationMark name={data.vendor} files={markFiles} /> })}
        />
      ) : data.name === undefined ? (
        <>
          <span className="flex min-w-0 items-center justify-between gap-2">
            <span className="truncate font-mono text-sm font-medium" title={data.label}>
              {data.kind === 'missing' ? `Missing: ${data.label}` : data.label}
            </span>
            {category !== null && <CategoryMark category={category} />}
          </span>
          <span className="flex items-center gap-1 text-xs text-fg-muted">
            {data.vendor !== undefined && <IntegrationMark name={data.vendor} files={markFiles} />}
            {data.kind === 'trigger' && categoryOf !== null && (
              <CategoryMark category="trigger" iconOnly />
            )}
            {data.kind === 'step'
              ? data.type
              : data.kind === 'trigger'
                ? 'Trigger'
                : 'Not in this definition'}
          </span>
        </>
      ) : (
        <>
          <span className="flex min-w-0 items-center justify-between gap-2">
            <span className="truncate font-medium" title={data.name}>
              {data.name}
            </span>
            {category !== null && <CategoryMark category={category} />}
          </span>
          <span className="flex min-w-0 items-center gap-1">
            {data.vendor !== undefined && <IntegrationMark name={data.vendor} files={markFiles} />}
            <span className="truncate font-mono text-xs text-fg-muted" title={data.label}>
              {`${data.label} · ${data.type ?? ''}`}
            </span>
          </span>
        </>
      )}
      {data.answers !== undefined && <AnswerChips answers={data.answers} />}
      {data.diff !== undefined && (
        <span className="flex items-center gap-2">
          <span className="graph-diff-mark text-xs font-medium">{DIFF_WORDS[data.diff]}</span>
          {data.diff === 'removed' && data.kind === 'step' && restore !== null && (
            <Button
              variant="secondary"
              className={FOLD_BUTTON}
              // A read-only card ignores the pointer; its Restore must not.
              ref={takePointer}
              aria-label={`Restore ${data.label}`}
              {...(data.inTabOrder === false ? { tabIndex: -1 } : {})}
              onFocus={(event) => {
                if (event.currentTarget.matches(':focus-visible')) showCard();
              }}
              onKeyDown={keepKeys}
              onClick={() => {
                restore(data.label);
              }}
            >
              Restore
            </Button>
          )}
        </span>
      )}
      {data.duplicate === true && (
        <span className="text-xs text-danger-text">Duplicate id: publish refuses this</span>
      )}
      {(data.issues !== undefined || badge !== undefined || drafted) && (
        <span className="flex min-w-0 gap-1">
          {data.issues !== undefined && (
            <Badge
              tone={data.issues.fix > 0 ? 'danger' : 'warn'}
              corner="own"
              className="justify-self-start rounded-full"
            >
              {countLabel(data.issues)}
            </Badge>
          )}
          {badge !== undefined && <IdempotencyBadge badge={badge} />}
          {drafted && (
            <Badge
              tone="none"
              corner="own"
              className="justify-self-start rounded-full border-primary text-fg"
              data-drafted="true"
            >
              AI drafted
            </Badge>
          )}
        </span>
      )}
      {test !== undefined && <TestCardLine visit={test} />}
      {test === undefined && visit === null && (
        <span className="text-xs text-fg-subtle">Not reached</span>
      )}
      {foldable.length > 0 && fold !== null && (
        <span className="flex gap-1">
          {foldable.map(({ branch, steps }) => branchControl(props.id, branch, data.label, steps))}
        </span>
      )}
      {test === undefined && visit != null && (
        <span className="flex flex-wrap items-center gap-2 text-xs">
          <StatusChip status={visit.status} />
          {stepHref === null ? (
            <span>Step {visit.seq}</span>
          ) : (
            <a
              href={stepHref(visit.seq)}
              onFocus={showCard}
              className="nodrag"
              aria-current={data.openSeq === visit.seq ? 'step' : undefined}
            >
              {visit.count > 1
                ? `Step ${String(visit.seq)}, ran ${String(visit.count)} times`
                : `Step ${String(visit.seq)}`}
            </a>
          )}
          {visit.attempt > 1 && (
            <span className="graph-retry rounded-control border border-border px-1">
              {`Attempt ${String(visit.attempt)}`}
            </span>
          )}
        </span>
      )}
      {data.kind !== 'missing' && (
        <Handle type="source" position={side.out} isConnectable={false} />
      )}
      {data.kind === 'step' && (
        <>
          <Handle id={BACK_OUT} type="source" position={side.back} isConnectable={false} />
          <Handle id={BACK_IN} type="target" position={side.back} isConnectable={false} />
        </>
      )}
    </div>
  );
}
