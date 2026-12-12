import {
  use,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
} from 'react';
import type { WorkflowDefinition, WorkflowUi } from '@relay/contract';
import type { UndoAction } from '@relay/contract/undo-handler';
import { createPortal } from 'react-dom';
import { Button } from '../components/button.js';
import { Braces, Command, ICON, Redo2, TriangleAlert, Undo2 } from '../components/icons.js';
import { BarSlotsContext } from './bar-slots.js';
import { PresenceBar } from './presence-bar.js';
import { useBuilderPresence } from './use-presence.js';
import { StepComments } from './step-comments.js';
import { FormDialog } from '../components/form-dialog.js';
import { useCatalog } from '../hooks/use-catalog.js';
import { nlCompilerEnabled, useBootFlags } from '../hooks/use-profile.js';
import { Narration } from '../narrator/narration.js';
import { overlayOf } from '../simulator/simulation.js';
import { testRunOf } from '../simulator/test-run.js';
import { TestRunCard, TestRunContext } from './test-run-overlay.js';
import { TestPanel, type SimulationResult } from '../simulator/test-panel.js';
import type { CodeStepEvent } from './code-editor.js';
import { useView } from '../app/view.js';
import { DefinitionJsonPanel, useJsonViewPreference } from './definition-json-panel.js';
import type { AnswerRename } from './ask-ai-composer.js';
import { Canvas, type CardMove } from './canvas.js';
import { ComparePanel } from './compare-panel.js';
import { newNotePlace, seedFromUi, uiFor, type LayoutSeed } from './layout-sidecar.js';
import { NotesPanel } from './notes-panel.js';
import { GroupsPanel } from './groups-panel.js';
import {
  GROUPS_MAX,
  groupName,
  membersOf,
  newGroupId,
  nextGroupLabel,
  withMembers,
  type Group,
} from './groups.js';
import { NOTE_SIZE, newNoteId, noteCardId, type Note } from './notes.js';
import { layoutGraph } from './layout.js';
import { UndoSection } from './undo-section.js';
import { handlerIdFor, undoModeOf, undoSaveOf, withUndoRouting } from './undo-model.js';
import { useLayoutSave } from './use-layout-save.js';
import { useUndoHandler } from './use-undo-handler.js';
import { renameAnswerRefs, renameChoiceCompares } from './composer-rename.js';
import { copySteps, parseClip, pasteSteps } from './clipboard.js';
import { unshownAt } from './approval-context.js';
import { type ApprovalData } from './approval-form.js';
import { type ConditionData } from './condition-form.js';
import {
  addToGroup,
  conditionGroupOf,
  groupShrunk,
  removeFromGroup,
  switchJoin,
  type ConditionGroup,
} from './condition-group.js';
import { choicesFor, isNumericOp, numericProblem } from './condition-model.js';
import { dataSources, refLabel, refState, type SampleData } from './data-sources.js';
import {
  connect,
  deleteSteps,
  insertStep,
  isCondition,
  portsOf,
  done,
  setEntry,
  setParam,
  setParams,
  type BranchChoice,
  type EdgeRef,
  type EditResult,
  type NodeDef,
  type Port,
} from './edits.js';
import { buildGraph, TRIGGER_ID } from './graph-model.js';
import { canRedo, canUndo, record, redo, startHistory, undo, type History } from './history.js';
import { regrouped, withDefinition, withLayout, type Draft } from './draft.js';
import { InsertContext } from './insert-edge.js';
import { useStableHandler } from '../hooks/use-stable-handler.js';
import { IdempotencyContext, IdempotencyNote } from './idempotency-badge.js';
import { ImportedMarksContext } from './imported-marks.js';
import { useImportedMarks } from '../hooks/use-integrations.js';
import { nextProblem, type Fix } from './fixes.js';
import { countLabel, countsByNode, decorate, stepIssues } from './issues.js';
import { IssuesPanel } from './issues-panel.js';
import { StepIssues } from './step-issues.js';
import { PublishDialog } from './publish-dialog.js';
import { BuilderPalette, builderCommands, type BuilderDialog } from './builder-palette.js';
import { isPaletteKey } from '../app/shortcuts.js';
import { takesText } from '../app/view.js';
import { paletteSteps, StepPalette } from './step-palette.js';
import { rememberStep } from './recent-steps.js';
import { StepForm, type CatalogEntry, type FieldData } from './step-form.js';
import { TriggerPanel } from './trigger-panel.js';
import { sampleFor } from './trigger-setup.js';
import { said as selectionSaid, StepsList } from './steps-list.js';
import { keepUnchanged } from './stable-graph.js';
import { restoreStep } from './restore-step.js';
import { useStepIdempotency } from './use-idempotency.js';
import { useSampleData } from './use-sample-data.js';
import { useValidation } from './use-validation.js';
import { DescribePanel, DescribeReview, DraftedNote } from './describe-panel.js';
import {
  DraftedContext,
  draftedSteps,
  dropHandoff,
  heldHandoff,
  markedSteps,
  printOf,
  stepPrint,
  stepsOf,
} from './drafted-steps.js';
import { addedSteps, useDescribeReview } from './use-describe.js';
import { StepRoutePicker } from './step-route-picker.js';
import { pruneRoutes, routeOf, setRoute } from './step-routes.js';
import { useRouteChoices } from '../hooks/use-ai-settings.js';

const PORT_NAMES: Readonly<Record<Port, string>> = {
  next: 'Then',
  on_true: 'Yes',
  on_false: 'No',
};
const CHOICES: readonly { value: BranchChoice; label: string }[] = [
  { value: 'keep_yes', label: 'Keep the Yes branch' },
  { value: 'keep_no', label: 'Keep the No branch' },
  { value: 'end', label: 'Keep neither: the path ends here' },
];
const SMALL = 'px-2! py-0.5! text-xs';
// The bar's tools row, as the app preview draws it: quiet buttons, icon-only for undo and redo.
const TOOL = 'min-h-8 px-2! text-sm';
const TOOL_ICON = 'size-8 px-0! aria-disabled:border-transparent! aria-disabled:bg-transparent!';

/** The step's last simulated attempt in a result, for the code editor (REQ-498). */
function lastStepEvent(result: SimulationResult | null, node: string): CodeStepEvent | null {
  const steps = (result?.events ?? []).filter(
    (e): e is CodeStepEvent => e.type === 'step' && e.node_id === node,
  );
  return steps.at(-1) ?? null;
}

function whereOf(edge: EdgeRef): string {
  return 'port' in edge
    ? `The new step goes after ${edge.from}${edge.port === 'next' ? '' : `, on its ${PORT_NAMES[edge.port]} branch`}.`
    : 'The new step goes first, right after the trigger.';
}

/** Where a palette-added step lands, short enough for the palette's hint column. */
function shortWhere(edge: EdgeRef): string {
  return 'port' in edge
    ? `after ${edge.from}${edge.port === 'next' ? '' : ` (${PORT_NAMES[edge.port]})`}`
    : 'at the start';
}

/** One way out of the selected step: where it goes, Connect to…, and a step added on it. */
function WayOut(props: {
  node: NodeDef;
  port: Port;
  ids: readonly string[];
  onConnect: (target: string | null) => void;
  onAdd: () => void;
}): JSX.Element {
  const { node, port } = props;
  const current = node[port] ?? '';
  // Follows the definition when an edit (or undo) changes where this way out goes.
  const [choice, setChoice] = useState({ from: current, target: current });
  if (choice.from !== current) setChoice({ from: current, target: current });
  const target = choice.from === current ? choice.target : current;
  const selectId = useId();
  const name = PORT_NAMES[port];
  return (
    <div className="flex flex-wrap items-end gap-2">
      <label htmlFor={selectId} className="grid gap-1 text-sm">
        {`${name}: connect to`}
        <select
          id={selectId}
          value={target}
          onChange={(e) => {
            setChoice({ from: current, target: e.target.value });
          }}
          className="rounded-control border px-2 py-1"
        >
          <option value="">End</option>
          {[...new Set(props.ids)].map((id) => (
            <option key={id} value={id}>
              {id === node.id ? `${id} (itself, a loop)` : id}
            </option>
          ))}
        </select>
      </label>
      <Button
        variant="secondary"
        className={SMALL}
        onClick={() => {
          props.onConnect(target === '' ? null : target);
        }}
      >
        Connect
      </Button>
      <Button variant="secondary" className={SMALL} onClick={props.onAdd}>
        {`Add a step on ${name}`}
      </Button>
    </div>
  );
}

/**
 * The builder's editing (REQ-316): the canvas, the actions for what's selected, undo and redo,
 * and copy and paste as plain text. Edits are page state until the builder saves drafts
 * (REQ-314).
 */
export function BuilderEditor(props: {
  workflowId: string;
  definition: WorkflowDefinition;
  /** The stored layout and its revision; null keeps the layout as page state (graded). */
  layout?: { readonly ui: WorkflowUi; readonly revision: number } | null;
}): JSX.Element {
  // Seeded once from the stored layout: names, branch names and cards placed by hand.
  const [seed] = useState<LayoutSeed>(() =>
    props.layout == null
      ? {
          names: {},
          branchNames: {},
          pinned: {},
          notes: [],
          knownNotes: new Set(),
          groups: [],
          groupOf: {},
          knownGroups: new Set(),
          drafted: {},
        }
      : seedFromUi(props.layout.ui, layoutGraph(buildGraph(props.definition))),
  );
  // Where cards and notes sit, names and groups are undone with the steps, so a move or a name
  // is an edit like any other (REQ-518). Plain step names (REQ-313), branch names (REQ-320) and
  // groups (REQ-326 part four) are kept in the layout sidecar in production.
  const [history, setHistory] = useState<History<Draft>>(() =>
    startHistory({
      definition: props.definition,
      pinned: seed.pinned,
      notes: seed.notes,
      names: seed.names,
      branchNames: seed.branchNames,
      groups: seed.groups,
      groupOf: seed.groupOf,
    }),
  );
  // Undos (REQ-583) are kept apart from the edit history and saved into their own handler; the
  // definition carries the matching on_failure, so the checks, canvas and publish all see it.
  const boot = useBootFlags();
  const failureRouting =
    boot?.flags.some((f) => f.name === 'RELAY_FAILURE_ROUTING' && f.value) ?? false;
  const undoHandlerId = handlerIdFor(props.workflowId);
  const handlerRead = useUndoHandler(failureRouting ? undoHandlerId : null);
  // The definition as the server holds it, for the publish dialog's diff (REQ-323) and
  // the undo handler check (REQ-583).
  const [saved, setSaved] = useState(props.definition);
  const {
    definition: present,
    pinned,
    notes,
    names,
    branchNames,
    groups,
    groupOf,
  } = history.present;
  const catalog = useCatalog();
  const catalogNodes = catalog.data?.nodes;
  const requiresApproval = useMemo(
    () =>
      catalogNodes === undefined
        ? null
        : (type: string) => catalogNodes.find((n) => n.type === type)?.requires_approval ?? true,
    [catalogNodes],
  );
  const undoMode = useMemo(
    () => undoModeOf(saved, present, failureRouting, handlerRead, requiresApproval),
    [saved, present, failureRouting, handlerRead, requiresApproval],
  );
  const [undoEdits, setUndoEdits] = useState<Readonly<Record<string, UndoAction>> | null>(null);
  const undos = useMemo(() => {
    const all = undoEdits ?? (undoMode.kind === 'ours' ? undoMode.saved : {});
    // A deleted step, or one whose type no longer sends anything, takes its undo with it.
    const outbound = new Set(
      present.nodes
        .filter((n) => catalogNodes?.find((c) => c.type === n.type)?.side_effect === true)
        .map((n) => n.id),
    );
    return Object.fromEntries(Object.entries(all).filter(([id]) => outbound.has(id)));
  }, [undoEdits, undoMode, present, catalogNodes]);
  const hasUndos = Object.keys(undos).length > 0;
  const routedHandler = undoMode.kind === 'ours' ? undoMode.handlerId : null;
  const definition = useMemo(
    () => (routedHandler === null ? present : withUndoRouting(present, routedHandler, hasUndos)),
    [present, routedHandler, hasUndos],
  );
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  // A counter, so the same words twice still change the live region and are read again.
  const [said, setSaid] = useState({ text: '', n: 0 });
  const setStatus = useCallback((text: string) => {
    setSaid((prev) => ({ text, n: prev.n + 1 }));
  }, []);
  const saveLayout = useLayoutSave(props.workflowId, props.layout ?? null, (message) => {
    setStatus(`The layout didn't save: ${message}.`);
  });
  // After a panel action the button pressed may be gone; focus goes to the panel's heading.
  const heading = useRef<HTMLHeadingElement>(null);
  const [focusHeading, setFocusHeading] = useState(0);
  useEffect(() => {
    if (focusHeading > 0) heading.current?.focus();
  }, [focusHeading]);
  const toHeading = (): void => {
    setFocusHeading((n) => n + 1);
  };
  // Cancel returns focus to what opened a dialog; a submit sends it to the heading instead.
  const [dialogReturn, setDialogReturn] = useState(true);
  const [palette, setPalette] = useState<EdgeRef | null>(null);
  const [builderDialog, setBuilderDialog] = useState<BuilderDialog>(null);
  const [deleting, setDeleting] = useState<Readonly<Record<string, BranchChoice>> | null>(null);
  const badges = useStepIdempotency(definition);
  const importedMarks = useImportedMarks();
  const paletteNotice = catalog.isPending
    ? 'Loading the steps…'
    : catalog.isError
      ? "The step list didn't load. Close this and try again."
      : null;
  const steps = useMemo(() => paletteSteps(catalog.data?.nodes ?? []), [catalog.data]);
  const typeNames = useMemo(
    () => Object.fromEntries((catalog.data?.nodes ?? []).map((n) => [n.type, n.ui?.name])),
    [catalog.data],
  );
  // Canvas notes are kept in the layout sidecar (REQ-326 part four); every id this page had, so
  // a note deleted here isn't taken back from another tab's save.
  const knownNotes = useRef(new Set(seed.knownNotes));
  const knownGroups = useRef(new Set(seed.knownGroups));
  const liveIds = useMemo(() => new Set(definition.nodes.map((n) => n.id)), [definition]);
  const members = useMemo(() => membersOf(groupOf, liveIds), [groupOf, liveIds]);
  // What the canvas frames: deleted steps keep their group only for undo.
  const liveGroupOf = useMemo(
    () => Object.fromEntries(Object.entries(groupOf).filter(([step]) => liveIds.has(step))),
    [groupOf, liveIds],
  );
  const foldGroup = (id: string, folded: boolean): void => {
    setHistory((h) =>
      withLayout(h, (d) => ({
        groups: d.groups.map((g) => {
          if (g.id !== id) return g;
          // Unfolded is stored as no flag, as a group starts.
          return folded ? { ...g, collapsed: true } : { id: g.id, label: g.label };
        }),
      })),
    );
    const group = groups.find((g) => g.id === id);
    const name = group === undefined ? 'the group' : groupName(group);
    setStatus(folded ? `Folded ${name} into one card.` : `Unfolded ${name}.`);
  };
  /** Applies new memberships and drops the groups they leave empty, saying which. */
  const regroup = (assign: Readonly<Record<string, string>>, added?: Group): string => {
    // Recorded against the latest draft; the render's copy only words the status line.
    setHistory((h) => withLayout(h, (d) => regrouped(d, assign, added)));
    const all = added === undefined ? groups : [...groups, added];
    const kept = withMembers(all, { ...groupOf, ...assign });
    const emptied = all.filter((g) => !kept.includes(g)).map(groupName);
    if (emptied.length === 0) return '';
    return ` ${emptied.join(', ')} had no steps left and ${emptied.length === 1 ? 'is' : 'are'} gone.`;
  };
  // The canvas's "go to a card", so the Notes list can show a note.
  const showCard = useRef<((id: string) => void) | null>(null);
  // Bumped when a field loses focus, which choosing another step always does, so a later edit
  // to the same field is its own undo step.
  const [typingRound, setTypingRound] = useState(0);
  const endTyping = useCallback(() => {
    setTypingRound((n) => n + 1);
  }, []);
  // A simulation's path shows on the cards until the draft changes under it (REQ-335).
  const [simulation, setSimulation] = useState<SimulationResult | null>(null);
  // The code editor's "Run with sample" asks the Simulation panel to run up to its step (REQ-498).
  const [simAsk, setSimAsk] = useState<{ node: string; n: number } | null>(null);
  const [simBusy, setSimBusy] = useState(false);
  const [simAskFailed, setSimAskFailed] = useState(false);
  const view = useView();
  const [jsonOpen, setJsonOpen] = useJsonViewPreference();
  const overlay = useMemo(
    () =>
      simulation !== null && simulation.definition === definition
        ? overlayOf(simulation.events, simulation.shown)
        : undefined,
    [simulation, definition],
  );
  const testRun = useMemo(
    () =>
      simulation !== null && simulation.definition === definition
        ? testRunOf(definition, simulation.events, simulation.shown)
        : null,
    [simulation, definition],
  );
  const [publishing, setPublishing] = useState(false);
  const checks = useValidation(definition);
  const toFix = checks.issues.filter((i) => i.severity === 'error').length;
  const toCheck = checks.issues.length - toFix;
  const bar = use(BarSlotsContext);
  // REQ-562: a description drafted on the server, shown here until it is kept or discarded.
  const canDescribe = nlCompilerEnabled(useBootFlags());
  const review = useDescribeReview(props.workflowId);
  // What the editor shows right now, read when a draft arrives after a long model call. Synced as
  // the render commits, so no answer landing before a passive effect reads the one before.
  const shownNow = useRef(definition);
  const historyNow = useRef(history);
  useLayoutEffect(() => {
    shownNow.current = definition;
    historyNow.current = history;
  }, [definition, history]);
  // The undo history as the draft found it, so Discard drops the drafted states from it.
  const beforeDraft = useRef<History<Draft> | null>(null);
  // REQ-328: a workflow the describe page just drafted carries the compiler's words and marks.
  const [fromDescription] = useState(() => heldHandoff(props.workflowId));
  const [noteOpen, setNoteOpen] = useState(fromDescription !== null);
  // Fingerprints of the marked steps: the stored ones, plus the compiler's on a handoff. They
  // are saved in the layout sidecar, so the marks outlast this visit (REQ-328 part three).
  const [prints, setPrints] = useState<Readonly<Record<string, string>>>(() => {
    if (fromDescription === null) return seed.drafted;
    const handed: Record<string, string> = { ...seed.drafted };
    for (const [id, json] of fromDescription.steps) handed[id] = printOf(json);
    return handed;
  });
  // Read once into state, then dropped, so a later visit in this page load shows no note or marks.
  useEffect(() => {
    dropHandoff(props.workflowId);
  }, [props.workflowId]);
  const described = review.described;
  // Joined to a string first, so an edit that leaves the marks alone keeps the same set and the
  // canvas doesn't lay itself out again (a card moved by hand stays put).
  const draftedKey = useMemo(() => {
    const marks = markedSteps(prints, definition);
    if (described !== null) {
      // In a describe review, the steps the description wrote or changed.
      const before = stepsOf(described.previous.nodes);
      const wrote = stepsOf(described.drafted.nodes);
      for (const id of draftedSteps(wrote, definition)) {
        if (before.get(id) !== wrote.get(id)) marks.add(id);
      }
    }
    return [...marks].sort().join('\n');
  }, [prints, described, definition]);
  const drafted = useMemo(
    () => new Set(draftedKey === '' ? [] : draftedKey.split('\n')),
    [draftedKey],
  );
  const presence = useBuilderPresence(props.workflowId, definition);
  const [shownPath, setShownPath] = useState<string | null>(null);
  const pathIds = checks.issues.find((i) => i.key === shownPath)?.path_node_ids;
  const graph = useMemo(
    () => buildGraph(definition, overlay, names, branchNames),
    [definition, overlay, names, branchNames],
  );
  const counts = useMemo(() => countsByNode(checks.issues), [checks.issues]);
  const fresh = useMemo(
    () => decorate(graph, counts, new Set(pathIds ?? [])),
    [graph, counts, pathIds],
  );
  // Most edits change a step's settings, not its card: keep the drawn graph, so the canvas
  // doesn't lay out and redraw 200 cards on every key press (REQ-326).
  const [kept, setKept] = useState(() => ({ from: fresh, graph: fresh }));
  const drawn = kept.from === fresh ? kept.graph : keepUnchanged(kept.graph, fresh);
  if (kept.from !== fresh) setKept({ from: fresh, graph: drawn });
  // What the stored layout depends on: the cards and links, names and hand placements. Badges,
  // checks, paths and test runs change the drawn cards but never this, so they save nothing.
  const layoutKey = useMemo(
    () =>
      JSON.stringify([
        graph.nodes.map((n) => n.id),
        graph.edges.map((e) => [e.source, e.target, e.data?.branch ?? '']),
        names,
        branchNames,
        pinned,
        notes,
        groups,
        groupOf,
        prints,
      ]),
    [graph, names, branchNames, pinned, notes, groups, groupOf, prints],
  );
  // Compared, not counted, so opening (and StrictMode's second run) saves nothing, except a
  // handoff from the describe page, whose marks are saved at once (REQ-328 part three).
  const lastLayout = useRef(fromDescription === null ? layoutKey : '');
  useEffect(() => {
    if (lastLayout.current === layoutKey) return;
    lastLayout.current = layoutKey;
    const seed = {
      names,
      branchNames,
      pinned,
      notes,
      knownNotes: knownNotes.current,
      groups,
      groupOf,
      knownGroups: knownGroups.current,
      drafted: prints,
    };
    // Built when the save runs, from the definition as it is then.
    saveLayout((stored) => {
      const at = shownNow.current;
      return uiFor(stored, at, seed, layoutGraph(buildGraph(at)));
    });
  }, [layoutKey, names, branchNames, pinned, notes, groups, groupOf, prints, saveLayout]);
  // Under 768 px the Steps list is the editor and the canvas waits behind a button (REQ-317).
  const [showCanvas, setShowCanvas] = useState(false);
  const canvasId = useId();
  const ids = [...new Set(definition.nodes.map((n) => n.id))];
  const picked = ids.filter((id) => selected.has(id));
  const only = picked.length === 1 ? definition.nodes.find((n) => n.id === picked[0]) : undefined;
  const onlyBadge = only === undefined ? undefined : badges.get(only.id);
  const onlyTest = only === undefined ? undefined : testRun?.steps.get(only.id);

  const apply = (result: EditResult, said: string, select?: readonly string[]): void => {
    if (!result.ok) {
      setStatus(result.message);
      return;
    }
    // Every command's result drops routes of steps it removed, fixes and pastes included, so
    // publish never sees an `ai_routes` entry for a missing step (D-1645).
    setHistory((h) => withDefinition(h, pruneRoutes(result.definition)));
    if (select !== undefined) setSelected(new Set(select));
    setStatus(said);
  };
  // Bumped to send focus to the Issues heading after a fix there that selects no step.
  const [issuesFocus, setIssuesFocus] = useState(0);
  // One fix is one history entry, so one Undo takes it back (REQ-516).
  const applyFix = (fix: Fix, from: 'step' | 'panel'): void => {
    const result = fix.apply(definition);
    if (!result.ok) {
      // The button stays, and so does focus, beside the status saying why.
      setStatus(result.message);
      return;
    }
    apply(result, result.said ?? fix.said, result.select);
    // The fix's button goes with its finding: focus moves to the step it touched, or back to
    // the list it was in, never to the page.
    if (result.select !== undefined || from === 'step') toHeading();
    else setIssuesFocus((n) => n + 1);
  };
  // A drag is one undo step; a run of arrow presses on the same cards is one too (REQ-518).
  const onMove = (move: CardMove): void => {
    setHistory((h) =>
      record(
        h,
        {
          ...h.present,
          ...(move.pinned === undefined ? {} : { pinned: move.pinned }),
          ...(move.notes === undefined ? {} : { notes: move.notes }),
        },
        move.keys === undefined ? undefined : `keys\u0000${move.keys.run}`,
      ),
    );
    if (move.keys !== undefined) setStatus(move.keys.said);
  };
  const changeNotes = (change: (prev: readonly Note[]) => Note[], typing?: string): void => {
    setHistory((h) => record(h, { ...h.present, notes: change(h.present.notes) }, typing));
  };
  const step = (move: typeof undo, verb: string): void => {
    // A redo brings drafted cards back as new ones; their fade has been seen once.
    review.stopArriving();
    const next = move(history);
    setStatus(next === history ? `Nothing to ${verb.toLowerCase()}.` : `${verb} done.`);
    setHistory(next);
  };
  const openPalette = (edge: EdgeRef): void => {
    if (catalog.isError) void catalog.refetch();
    setDialogReturn(true);
    setPalette(edge);
  };
  // Every drawn edge reads this from context: the same function each render, so a key press in a
  // step's settings doesn't redraw them all (D-1902).
  const insertHere = useStableHandler(openPalette);
  const onSelectionChange = useCallback((next: readonly string[]) => {
    setSelected((prev) =>
      prev.size === next.length && next.every((id) => prev.has(id)) ? prev : new Set(next),
    );
  }, []);

  // Example values: the samples store's, else the trigger example the definition carries.
  // Read once a picker first opens, so a builder session that never inserts data costs nothing.
  const [wantSamples, setWantSamples] = useState(false);
  const example = definition.usage?.examples?.[0];
  const stored = useSampleData(props.workflowId, ids, wantSamples);
  const exampleInput = example?.input;
  // Routes are served only in production with the gateway and provider connections on.
  const routesOn =
    boot?.profile === 'production' &&
    ['RELAY_AI_GATEWAY', 'RELAY_PROVIDER_CONNECTIONS'].every((flag) =>
      boot.flags.some(({ name, value }) => name === flag && value),
    );
  const routeChoices = useRouteChoices(routesOn);
  const schedulesOn =
    boot === undefined
      ? undefined
      : boot.flags.some(({ name, value }) => name === 'RELAY_SCHEDULES' && value);
  const samples = useMemo(
    (): SampleData =>
      stored.data.trigger === undefined && exampleInput !== undefined
        ? { ...stored.data, trigger: exampleInput }
        : stored.data,
    [stored.data, exampleInput],
  );
  // What the selected step can read, for its fields' "Insert data…" and chips (REQ-319).
  const fieldData = useMemo((): FieldData | undefined => {
    if (only === undefined) return undefined;
    const sources = dataSources(definition, only.id, {
      catalog: catalog.data?.nodes ?? [],
      names,
      samples,
    });
    const available = sources.flatMap((s) =>
      s.id === null ? [] : [{ id: s.id, availability: s.availability }],
    );
    return {
      sources,
      label: (part) => refLabel(part.ref, { names, sources }),
      state: (part) => refState(part.ref, definition, available),
      onOpen: () => {
        setWantSamples(true);
      },
      ...(stored.failed
        ? { notice: "Some example values didn't load. The fields are still right." }
        : {}),
    };
  }, [definition, only, catalog.data, names, samples, stored.failed]);
  // The selected condition's choices and numeric checks (REQ-320).
  const conditionData = ((): ConditionData | undefined => {
    if (only === undefined || only.type !== 'condition') return undefined;
    const nodes = catalog.data?.nodes ?? [];
    const numeric = isNumericOp(only.params?.['op']);
    const id = only.id;
    const group = conditionGroupOf(definition, id);
    return {
      choices: choicesFor(definition, nodes, only.params?.['left']),
      numeric: numeric
        ? {
            left: numericProblem(definition, nodes, only.params?.['left']),
            right: numericProblem(definition, nodes, only.params?.['right']),
          }
        : null,
      names: Object.hasOwn(branchNames, id) ? (branchNames[id] ?? {}) : {},
      group,
      maxSteps: definition.limits.max_steps,
      onAddToGroup: (join) => {
        const added = addToGroup(definition, id, join);
        apply(
          added,
          `Added ${added.id ?? 'a condition'} to the ${join.toUpperCase()} group.`,
          added.id === undefined ? undefined : [added.id],
        );
      },
      onSwitchJoin: () => {
        const to = group.join === 'and' ? 'OR' : 'AND';
        apply(switchJoin(definition, id), `The group is now an ${to} group.`);
      },
      onRemoveFromGroup: () => {
        apply(removeFromGroup(definition, id), `Removed ${id} from its group.`);
      },
      onNames: (next) => {
        setHistory((h) =>
          withLayout(
            h,
            (d) => ({ branchNames: { ...d.branchNames, [id]: next } }),
            `branch\u0000${id}\u0000${String(typingRound)}`,
          ),
        );
      },
    };
  })();
  // Any edit that shrinks the selected condition's group says so, since nothing else shows it.
  const onlyCondition = only?.type === 'condition' ? only.id : undefined;
  const seenGroup = useRef<{ id: string; group: ConditionGroup } | null>(null);
  useEffect(() => {
    const was = seenGroup.current;
    const now =
      onlyCondition === undefined
        ? null
        : { id: onlyCondition, group: conditionGroupOf(definition, onlyCondition) };
    seenGroup.current = now;
    if (was === null || now === null || was.id !== now.id) return;
    const words = groupShrunk(was.group, now.group);
    if (words !== null) setStatus(words);
  }, [definition, onlyCondition, setStatus]);
  // The selected approval's missing values and where it leads (REQ-322).
  const approvalData = useMemo((): ApprovalData | undefined => {
    if (only === undefined || only.type !== 'approval') return undefined;
    const index = definition.nodes.indexOf(only);
    const next = only.next ?? null;
    return {
      unshown: index < 0 ? [] : unshownAt(definition, index, catalog.data?.nodes ?? []),
      next,
      nextExists: next !== null && definition.nodes.some((n) => n.id === next),
    };
  }, [definition, only, catalog.data]);
  const undoSave = useMemo(
    () =>
      undoMode.kind !== 'ours'
        ? null
        : {
            handlerId: undoMode.handlerId,
            save:
              requiresApproval === null
                ? { kind: 'refused' as const, message: 'Loading the step types…' }
                : undoSaveOf(
                    definition,
                    undos,
                    undoMode.handlerId,
                    requiresApproval,
                    undoMode.handler,
                  ),
          },
    [undoMode, definition, undos, requiresApproval],
  );
  const formCatalog: CatalogEntry = catalog.isPending
    ? { state: 'loading' }
    : catalog.isError
      ? { state: 'error' }
      : { state: 'ready', node: catalog.data.nodes.find((n) => n.type === only?.type) };
  const setParamOf = (id: string, key: string, value: unknown): void => {
    const result = setParam(definition, id, key, value);
    if (!result.ok) {
      setStatus(result.message);
      return;
    }
    // Each keystroke lands at once, so the canvas never shows a stale value; undo takes back
    // the whole value typed into one field.
    setHistory((h) =>
      withDefinition(h, result.definition, `${id}\u0000${key}\u0000${String(typingRound)}`),
    );
  };

  // The picker's read may resolve after other edits, so it applies to the latest draft, not the
  // one it was clicked on.
  const pickParams = (
    id: string,
    update: (params: Readonly<Record<string, unknown>> | undefined) => Record<string, unknown>,
  ): void => {
    setHistory((h) => {
      const node = h.present.definition.nodes.find((n) => n.id === id);
      const result =
        node === undefined ? null : setParams(h.present.definition, id, update(node.params));
      return result?.ok === true ? withDefinition(h, result.definition) : h;
    });
    setStatus(`Picked an operation for ${id}.`);
  };
  // The new schema and every reference to the old name change together, as one undo step.
  const renameAnswer = (id: string, rename: AnswerRename, schema: unknown): void => {
    const moved =
      rename.kind === 'answer'
        ? renameAnswerRefs(definition, id, rename.from, rename.to)
        : renameChoiceCompares(definition, id, rename.field, rename.from, rename.to);
    apply(setParam(moved, id, 'output_schema', schema), `Renamed ${rename.from} to ${rename.to}.`);
  };
  const insert = (edge: EdgeRef, type: string): void => {
    const added = insertStep(definition, edge, { type });
    // A new AI step starts on the live default route (D-1642), and never on a route left behind
    // under a reused id; one undo takes the step and its route back.
    const fallback = routeChoices.fallback.data?.route ?? null;
    const live = routeChoices.routes.data?.some((r) => r.alias === fallback && !r.retired);
    const start = routesOn && live === true ? fallback : null;
    const result =
      added.ok && added.id !== undefined && type === 'ai'
        ? { ...setRoute(added.definition, added.id, start), id: added.id }
        : added;
    apply(
      result,
      `Added ${result.ok ? (result.id ?? type) : type}.`,
      result.id === undefined ? [] : [result.id],
    );
  };
  const remove = (choices: Readonly<Record<string, BranchChoice>>): void => {
    // Names stay, so undoing a delete brings the step back named; insert and paste clear a
    // reused id's name instead.
    apply(deleteSteps(definition, picked, choices), `Deleted ${picked.join(', ')}.`, []);
  };
  const startDelete = (): void => {
    const conditions = picked.filter((id) =>
      definition.nodes.some((n) => n.id === id && isCondition(n)),
    );
    if (conditions.length === 0) {
      remove({});
      toHeading();
    } else {
      setDialogReturn(true);
      setDeleting(Object.fromEntries(conditions.map((id) => [id, 'keep_yes' as const])));
    }
  };
  // Where a paste or a palette-added step lands: after the one selected step, or first.
  const onlyPort = only === undefined ? undefined : portsOf(only)[0];
  const addTarget: EdgeRef | null =
    picked.length === 0
      ? { trigger: true }
      : only === undefined || onlyPort === undefined
        ? null
        : { from: only.id, port: onlyPort };
  const paste = (text: string): void => {
    const target = addTarget;
    if (target === null) {
      setStatus('Select one step to paste after, or none to paste at the start.');
      return;
    }
    const clip = parseClip(text);
    if (!clip.ok) {
      setStatus(clip.message);
      return;
    }
    const result = pasteSteps(definition, clip.nodes, target);
    apply(
      result,
      `Pasted ${String(clip.nodes.length)} ${clip.nodes.length === 1 ? 'step' : 'steps'}.`,
      result.ids,
    );
  };

  // Shortcuts work only with focus on the canvas, so they never take a key from a form field.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    const key = e.key.toLowerCase();
    if (key === 'z') step(e.shiftKey ? redo : undo, e.shiftKey ? 'Redo' : 'Undo');
    else if (key === 'y' && !e.shiftKey) step(redo, 'Redo');
    else return;
    e.preventDefault();
  };

  // The builder's own palette and key list (REQ-514). Ctrl/Cmd+K works anywhere in the editor,
  // as the console's does elsewhere; `?` only on the canvas or a Steps row, so it never takes a
  // character typed into a field (WCAG 2.1.4). Taking the key here stops the console's own.
  const onBuilderKey = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.defaultPrevented || e.nativeEvent.isComposing) return;
    // Keys from a portalled dialog (the step picker, Publish) bubble here through React; that
    // dialog has the keys while it is open, as the console's own listener does.
    if (!(e.target instanceof Element) || !e.currentTarget.contains(e.target)) return;
    if (isPaletteKey(e.nativeEvent)) {
      e.preventDefault();
      if (catalog.isError) void catalog.refetch();
      setBuilderDialog('palette');
    } else if (
      e.key === '?' &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      !takesText(e.target) &&
      e.target.closest('.graph-canvas, [data-step-row]') !== null
    ) {
      e.preventDefault();
      setBuilderDialog('help');
    }
  };
  // True when the command places focus itself (a new step's heading, the step it deleted from),
  // so the palette leaves focus alone; otherwise it goes back to where the palette was opened.
  const runCommand = (id: string): boolean => {
    if (id === 'undo') step(undo, 'Undo');
    else if (id === 'redo') step(redo, 'Redo');
    else if (id === 'publish') setPublishing(true);
    else if (id === 'delete') {
      const direct = !picked.some((p) =>
        definition.nodes.some((n) => n.id === p && isCondition(n)),
      );
      startDelete();
      return direct;
    } else if (id.startsWith('add:') && addTarget !== null) {
      const type = id.slice('add:'.length);
      rememberStep(type);
      insert(addTarget, type);
      toHeading();
      return true;
    }
    return false;
  };

  return (
    <div className="grid gap-3" onKeyDown={onBuilderKey}>
      <PresenceBar
        enabled={presence.enabled}
        presence={presence.presence}
        mayEdit={presence.mayEdit}
        onTakeOver={presence.takeOver}
      />
      {bar.actions !== null &&
        createPortal(
          // A portal's keys still bubble to the editor's root through React, but that handler
          // only takes keys from inside its own DOM, so these groups carry it themselves.
          <div className="flex flex-wrap items-center gap-2" onKeyDown={onBuilderKey}>
            {/* The bar's count of what publish refuses or warns about; it opens the Issues list. */}
            {(toFix > 0 || toCheck > 0) && (
              <Button
                variant="ghost"
                className={`${SMALL} min-h-8 border-current! ${toFix > 0 ? 'bg-danger-subtle! text-danger-text' : 'bg-warning-subtle! text-warning-text'}`}
                onClick={() => {
                  setIssuesFocus((n) => n + 1);
                }}
              >
                <TriangleAlert {...ICON} />
                {[
                  toFix > 0 ? `${String(toFix)} to fix` : '',
                  toCheck > 0 ? `${String(toCheck)} to check` : '',
                ]
                  .filter(Boolean)
                  .join(', ')}
              </Button>
            )}
            <Button
              className="min-h-8 text-sm"
              aria-disabled={review.described !== null}
              onClick={() => {
                // Publish saves the editor's copy over the workflow, around the draft under review.
                if (review.described !== null) {
                  setStatus('Keep or discard the drafted workflow first.');
                  return;
                }
                setPublishing(true);
              }}
            >
              Publish…
            </Button>
          </div>,
          bar.actions,
        )}
      {bar.tools !== null &&
        createPortal(
          <div
            role="toolbar"
            aria-label="Edit"
            className="flex min-w-0 flex-1 flex-wrap items-center gap-1"
            onKeyDown={onBuilderKey}
          >
            {/* Never disabled: a button disabled under focus drops focus to the page. */}
            <Button
              variant="ghost"
              className={TOOL_ICON}
              aria-label="Undo"
              title="Undo (Ctrl+Z)"
              aria-keyshortcuts="Control+Z Meta+Z"
              aria-disabled={!canUndo(history)}
              onClick={() => {
                step(undo, 'Undo');
              }}
            >
              <Undo2 {...ICON} size={16} />
            </Button>
            <Button
              variant="ghost"
              className={TOOL_ICON}
              aria-label="Redo"
              title="Redo (Ctrl+Shift+Z)"
              aria-keyshortcuts="Control+Shift+Z Meta+Shift+Z Control+Y"
              aria-disabled={!canRedo(history)}
              onClick={() => {
                step(redo, 'Redo');
              }}
            >
              <Redo2 {...ICON} size={16} />
            </Button>
            <span aria-hidden="true" className="mx-1 h-5 w-px bg-border" />
            <Button
              variant="ghost"
              className={TOOL}
              aria-keyshortcuts="Control+K Meta+K"
              onClick={() => {
                if (catalog.isError) void catalog.refetch();
                setBuilderDialog('palette');
              }}
            >
              <Command {...ICON} />
              Commands
              <kbd className="rounded-control border px-1 font-mono text-xs text-fg-muted">
                Ctrl K
              </kbd>
            </Button>
            {/* The JSON view is a Developer view tool (REQ-324); Simple view never offers it. */}
            {view === 'developer' && (
              <Button
                variant="ghost"
                className={`${TOOL} aria-pressed:bg-subtle`}
                aria-pressed={jsonOpen}
                onClick={() => {
                  setJsonOpen(!jsonOpen);
                }}
              >
                <Braces {...ICON} />
                JSON
              </Button>
            )}
            <span className="ms-auto hidden text-xs text-fg-muted lg:inline">
              Shift+click to select several · <kbd className="font-mono">?</kbd> all keys
            </span>
          </div>,
          bar.tools,
        )}
      {view === 'developer' && jsonOpen && (
        <DefinitionJsonPanel
          definition={definition}
          ui={{ names, branch_labels: branchNames }}
          onApply={(next) => {
            // Like a typed field: one undo step per visit to the box, not per keystroke.
            setHistory((h) => withDefinition(h, next, `json\u0000${String(typingRound)}`));
          }}
          onLeave={endTyping}
        />
      )}
      {fromDescription !== null && noteOpen && (
        <DraftedNote
          handoff={fromDescription}
          onDismiss={() => {
            setNoteOpen(false);
            toHeading();
          }}
        />
      )}
      {review.described !== null ? (
        <DescribeReview
          described={review.described}
          shown={definition}
          checks={checks}
          busy={review.busy}
          error={review.error}
          onKeep={() => {
            if (described === null) return;
            const seedNow = {
              names,
              branchNames,
              pinned,
              notes,
              knownNotes: knownNotes.current,
              groups,
              groupOf,
              knownGroups: knownGroups.current,
              drafted: prints,
            };
            const editorUi = uiFor(
              described.ui,
              definition,
              seedNow,
              layoutGraph(buildGraph(definition)),
            );
            void review.keep(definition, editorUi).then((kept) => {
              if (kept === null) return;
              beforeDraft.current = null;
              // The kept review's marks are stored like a handoff's (REQ-328 part three).
              // From the committed definition, so a step the server normalised isn't left unmarked.
              const keptMarks = kept.definition.nodes.filter((n) => drafted.has(n.id));
              setPrints((p) => ({
                ...p,
                ...Object.fromEntries(keptMarks.map((n) => [n.id, stepPrint(n)])),
              }));
              // What was sent, as publish does, so a reshape on commit can't hold saves (REQ-337).
              setSaved(definition);
              setStatus('Kept. The workflow now has what the editor shows.');
              toHeading();
            });
          }}
          onDiscard={() => {
            void review.discard().then((previous) => {
              if (previous === null) return;
              const was = beforeDraft.current;
              beforeDraft.current = null;
              setHistory((h) => {
                const back = withDefinition(h, previous);
                // Undo goes on from before the draft, never back to it (its secret is a marker).
                return was === null ? back : { past: was.past, present: back.present, future: [] };
              });
              setStatus('Discarded. The editor shows what it had before.');
              toHeading();
            });
          }}
        />
      ) : (
        canDescribe && (
          <DescribePanel
            workflowId={props.workflowId}
            current={definition}
            onDrafted={(d, earlier) => {
              const before = shownNow.current;
              beforeDraft.current = historyNow.current;
              setHistory((h) => withDefinition(h, d.drafted));
              setSelected(new Set());
              review.start({ ...d, previous: before, added: addedSteps(before, d.drafted) });
              const n = d.drafted.nodes.length;
              const steps = `${String(n)} ${n === 1 ? 'step' : 'steps'}`;
              setStatus(
                earlier
                  ? `Showing the draft saved earlier, ${steps}. Keep or discard it.`
                  : `Drafted ${steps} from your description. Keep or discard it.`,
              );
            }}
          />
        )
      )}
      {overlay !== undefined && (
        <p className="m-0 rounded-control border border-primary px-2 py-1 text-sm">
          Simulation: the cards show the path this draft would take. Nothing ran for real.
        </p>
      )}
      <Button
        variant="secondary"
        className={`${SMALL} min-h-6 justify-self-start md:hidden`}
        aria-expanded={showCanvas}
        aria-controls={canvasId}
        onClick={() => {
          setShowCanvas((v) => !v);
        }}
      >
        {showCanvas ? 'Hide the canvas' : 'Show the canvas'}
      </Button>
      {/*
       * Three panes when the editor is 72rem wide or more: canvas, Steps, then the selected
       * step's form, the order they come in the document and the tab order (D-1981). The key
       * and clipboard handlers stay on the canvas and Steps only, so the inner grid becomes
       * `contents` there rather than taking the form inside it. There the panes run edge to
       * edge at the window's height, split by hairlines, each scrolling on its own (D-2355).
       */}
      <div className="@container min-[72rem]:-mx-7">
        <div className="grid gap-3 @6xl:h-[calc(100dvh-7.5rem)] @6xl:min-h-[34rem] @6xl:grid-cols-[minmax(0,1fr)_17rem_24rem] @6xl:grid-rows-[minmax(0,1fr)_auto] @6xl:gap-0 @6xl:border-y @6xl:bg-surface">
          <InsertContext.Provider value={insertHere}>
            <div
              className="grid gap-3 md:grid-cols-[minmax(0,1fr)_22rem] @6xl:contents"
              onKeyDown={onKeyDown}
              onCopy={(e) => {
                const text = copySteps(definition, picked);
                if (text === null) return;
                e.clipboardData.setData('text/plain', text);
                e.preventDefault();
                setStatus(
                  `Copied ${String(picked.length)} ${picked.length === 1 ? 'step' : 'steps'}.`,
                );
              }}
              onPaste={(e) => {
                e.preventDefault();
                paste(e.clipboardData.getData('text/plain'));
              }}
            >
              <div
                id={canvasId}
                className={`@6xl:col-start-1 @6xl:row-start-1 @6xl:min-h-0 ${showCanvas ? '' : 'hidden md:block'}`}
              >
                <ImportedMarksContext.Provider value={importedMarks}>
                  <IdempotencyContext.Provider value={badges}>
                    <DraftedContext.Provider value={drafted}>
                      <TestRunContext.Provider value={testRun}>
                        <Canvas
                          graph={drawn}
                          definition={definition}
                          label="Builder canvas"
                          mode="edit"
                          developer
                          heightClass="h-[70vh] @6xl:h-full @6xl:rounded-none @6xl:border-0"
                          selected={selected}
                          onSelectionChange={onSelectionChange}
                          {...(definition.on_failure === undefined
                            ? {}
                            : { onFailure: definition.on_failure.workflow_id })}
                          arriving={review.arriving}
                          pinned={pinned}
                          onMove={onMove}
                          {...(props.layout == null
                            ? {}
                            : {
                                notes,
                                groups,
                                groupOf: liveGroupOf,
                                onGroupFold: foldGroup,
                              })}
                          showRef={showCard}
                        />
                      </TestRunContext.Provider>
                    </DraftedContext.Provider>
                  </IdempotencyContext.Provider>
                </ImportedMarksContext.Provider>
              </div>
              <div className="order-first md:order-none @6xl:col-start-2 @6xl:row-span-2 @6xl:row-start-1 @6xl:min-h-0 @6xl:border-l">
                <ImportedMarksContext.Provider value={importedMarks}>
                  <StepsList
                    definition={definition}
                    names={names}
                    typeNames={typeNames}
                    trigger={graph.nodes.find((n) => n.id === TRIGGER_ID)?.data.label ?? 'Trigger'}
                    selected={selected}
                    onSelect={(next) => {
                      setSelected(new Set(next));
                      setStatus(selectionSaid(next));
                    }}
                    onAdd={openPalette}
                    onDelete={startDelete}
                  />
                </ImportedMarksContext.Provider>
              </div>
            </div>
          </InsertContext.Provider>
          <p
            role="status"
            className="m-0 min-h-5 text-sm @6xl:col-start-1 @6xl:row-start-2 @6xl:border-t @6xl:px-4 @6xl:py-1.5 @6xl:text-xs @6xl:text-fg-muted"
          >
            {said.text}
            {said.n % 2 === 1 ? '\u00a0' : ''}
          </p>
          <section
            aria-labelledby="step-actions"
            className="grid content-start gap-2 rounded-control border bg-surface px-3 pb-3 @6xl:col-start-3 @6xl:row-span-2 @6xl:row-start-1 @6xl:min-h-0 @6xl:overflow-auto @6xl:rounded-none @6xl:border-0 @6xl:border-l @6xl:px-4"
          >
            <h2
              id="step-actions"
              ref={heading}
              tabIndex={-1}
              className="-mx-3 my-0 flex min-h-12 items-center border-b px-3 py-2.5 text-sm font-semibold @6xl:-mx-4 @6xl:px-4"
            >
              {picked.length === 0
                ? 'No step selected'
                : picked.length === 1
                  ? `Step ${picked[0] ?? ''}`
                  : `${String(picked.length)} steps selected`}
            </h2>
            {picked.length === 0 && (
              <>
                <p className="m-0 text-sm text-fg-muted">
                  Select a step on the canvas or in the Steps list to change it. Shift+click adds a
                  step to the selection. Ctrl+V pastes copied steps at the start.
                </p>
                <div className="flex flex-wrap gap-1">
                  <Button
                    variant="secondary"
                    className={SMALL}
                    onClick={() => {
                      openPalette({ trigger: true });
                    }}
                  >
                    Add a first step
                  </Button>
                </div>
              </>
            )}
            {only !== undefined && (
              <>
                <StepForm
                  key={only.id}
                  node={only}
                  catalog={formCatalog}
                  name={Object.hasOwn(names, only.id) ? (names[only.id] ?? '') : ''}
                  onName={(name) => {
                    const id = only.id;
                    setHistory((h) =>
                      withLayout(
                        h,
                        (d) => ({ names: { ...d.names, [id]: name } }),
                        `name\u0000${id}\u0000${String(typingRound)}`,
                      ),
                    );
                  }}
                  onLeave={endTyping}
                  issues={stepIssues(checks.issues, only.id)}
                  {...(fieldData === undefined ? {} : { data: fieldData })}
                  onParam={(key, value) => {
                    setParamOf(only.id, key, value);
                  }}
                  onParams={(update) => {
                    pickParams(only.id, update);
                  }}
                  {...(conditionData === undefined ? {} : { condition: conditionData })}
                  {...(approvalData === undefined ? {} : { approval: approvalData })}
                  {...(only.type === 'code'
                    ? {
                        codeRun: {
                          last: lastStepEvent(simulation, only.id),
                          stale: simulation !== null && simulation.definition !== definition,
                          ran: simulation !== null,
                          failed: simAskFailed,
                          busy: simBusy,
                          onRun: () => {
                            setSimAskFailed(false);
                            setSimAsk((a) => ({ node: only.id, n: (a?.n ?? 0) + 1 }));
                          },
                        },
                      }
                    : {})}
                  onRename={(rename, schema) => {
                    renameAnswer(only.id, rename, schema);
                  }}
                />
                {routesOn && only.type === 'ai' && (
                  <StepRoutePicker
                    key={`${only.id}:route`}
                    value={routeOf(definition, only.id)}
                    routes={routeChoices.routes.data}
                    failed={routeChoices.routes.isError}
                    onChange={(route) => {
                      apply(
                        setRoute(definition, only.id, route),
                        route === null
                          ? `${only.id} now uses the worker's model.`
                          : `${only.id} now calls ${route}.`,
                      );
                    }}
                  />
                )}
                {onlyTest !== undefined && (
                  <TestRunCard run={testRun} id={only.id} names={names} badge={onlyBadge} />
                )}
                {onlyBadge !== undefined && <IdempotencyNote badge={onlyBadge} />}
                {catalog.data?.nodes.find((n) => n.type === only.type)?.side_effect === true && (
                  <UndoSection
                    key={`undo:${only.id}`}
                    nodeId={only.id}
                    mode={undoMode}
                    undo={undos[only.id]}
                    types={catalog.data.nodes}
                    onLeave={endTyping}
                    onChange={(next) => {
                      const rest = Object.fromEntries(
                        Object.entries(undos).filter(([id]) => id !== only.id),
                      );
                      setUndoEdits(next === undefined ? rest : { ...rest, [only.id]: next });
                    }}
                  />
                )}
                <StepIssues
                  nodeId={only.id}
                  issues={checks.issues}
                  definition={definition}
                  catalog={catalog.data?.nodes ?? []}
                  onFix={(fix) => {
                    applyFix(fix, 'step');
                  }}
                />
                <StepComments
                  key={`comments:${only.id}`}
                  workflowId={props.workflowId}
                  nodeId={only.id}
                />
                {portsOf(only).map((port) => (
                  <WayOut
                    key={`${only.id}:${port}`}
                    node={only}
                    port={port}
                    ids={ids}
                    onConnect={(target) => {
                      if (target === (only[port] ?? null)) {
                        setStatus(
                          `${only.id} ${PORT_NAMES[port]} already goes to ${target ?? 'End'}.`,
                        );
                        return;
                      }
                      apply(
                        connect(definition, { from: only.id, port }, target),
                        `${only.id} ${PORT_NAMES[port]} now goes to ${target ?? 'End'}.`,
                      );
                    }}
                    onAdd={() => {
                      openPalette({ from: only.id, port });
                    }}
                  />
                ))}
                <div className="flex flex-wrap gap-1">
                  <Button
                    variant="secondary"
                    className={SMALL}
                    aria-disabled={definition.entry === only.id}
                    onClick={() => {
                      if (definition.entry === only.id) {
                        setStatus(`The trigger already starts at ${only.id}.`);
                        return;
                      }
                      apply(setEntry(definition, only.id), `The trigger now starts at ${only.id}.`);
                    }}
                  >
                    Set as entry
                  </Button>
                </div>
              </>
            )}
            {picked.length > 0 && (
              <div className="flex flex-wrap gap-1">
                <Button
                  variant="destructive"
                  className={SMALL}
                  onClick={() => {
                    startDelete();
                  }}
                >
                  {picked.length === 1 ? 'Delete step' : 'Delete steps'}
                </Button>
                {props.layout != null && (
                  <Button
                    variant="secondary"
                    className={SMALL}
                    aria-disabled={groups.length >= GROUPS_MAX}
                    onClick={() => {
                      if (groups.length >= GROUPS_MAX) {
                        setStatus(`A workflow keeps up to ${String(GROUPS_MAX)} groups.`);
                        return;
                      }
                      const id = newGroupId(groups);
                      const label = nextGroupLabel(groups);
                      knownGroups.current.add(id);
                      const gone = regroup(Object.fromEntries(picked.map((step) => [step, id])), {
                        id,
                        label,
                      });
                      const n = picked.length;
                      setStatus(
                        `Grouped ${String(n)} ${n === 1 ? 'step' : 'steps'} as ${label}. Name it in the Groups list.${gone}`,
                      );
                    }}
                  >
                    Group
                  </Button>
                )}
                {props.layout != null && picked.some((step) => (groupOf[step] ?? '') !== '') && (
                  <Button
                    variant="secondary"
                    className={SMALL}
                    onClick={() => {
                      // '' records "ungrouped here", so a conflict save can't take another tab's group.
                      const gone = regroup(Object.fromEntries(picked.map((step) => [step, ''])));
                      setStatus(
                        `${picked.length === 1 ? `${picked[0] ?? ''} is` : 'The selected steps are'} in no group now.${gone}`,
                      );
                    }}
                  >
                    Remove from group
                  </Button>
                )}
              </div>
            )}
          </section>
        </div>
      </div>
      {props.layout != null && (
        <GroupsPanel
          groups={groups}
          members={members}
          onRename={(id, label) => {
            setHistory((h) =>
              withLayout(
                h,
                (d) => ({ groups: d.groups.map((g) => (g.id === id ? { ...g, label } : g)) }),
                `group\u0000${id}\u0000${String(typingRound)}`,
              ),
            );
          }}
          onLeave={endTyping}
          onSelect={(steps) => {
            setSelected(new Set(steps));
            setStatus(selectionSaid(steps));
          }}
          onFold={foldGroup}
          onUngroup={(id) => {
            const group = groups.find((g) => g.id === id);
            const label = group === undefined ? 'the group' : groupName(group);
            setHistory((h) =>
              withLayout(h, (d) => ({
                groups: d.groups.filter((g) => g.id !== id),
                groupOf: Object.fromEntries(
                  Object.entries(d.groupOf).map(([s, g]) => [s, g === id ? '' : g]),
                ),
              })),
            );
            setStatus(`Ungrouped ${label}. Its steps stay where they are.`);
          }}
        />
      )}
      {props.layout != null && (
        <NotesPanel
          notes={notes}
          onWrite={(id, text) => {
            changeNotes(
              (prev) => prev.map((n) => (n.id === id ? { ...n, text } : n)),
              `note\u0000${id}`,
            );
          }}
          onAdd={() => {
            const id = newNoteId(notes);
            knownNotes.current.add(id);
            changeNotes((prev) => [
              ...prev,
              {
                id,
                ...newNotePlace(shownNow.current, pinned, prev.length),
                w: NOTE_SIZE.w,
                h: NOTE_SIZE.h,
                text: '',
              },
            ]);
            setStatus('Added a note above the steps. Write it here; move it on the canvas.');
            return id;
          }}
          onDelete={(id) => {
            changeNotes((prev) => prev.filter((n) => n.id !== id));
            setStatus('Deleted the note.');
          }}
          onShow={(id) => {
            // Under 768 px the canvas waits behind a button; showing a note opens it.
            setShowCanvas(true);
            showCard.current?.(noteCardId(id));
          }}
        />
      )}
      <TriggerPanel
        workflowId={props.workflowId}
        trigger={definition.trigger}
        sample={sampleFor(example, stored.data.trigger)}
        onWantSample={() => {
          setWantSamples(true);
        }}
        schedulesOn={schedulesOn}
        onChange={(trigger, said) => {
          apply(done({ ...definition, trigger }), said);
        }}
        onLeave={endTyping}
      />
      <IssuesPanel
        checks={checks}
        definition={definition}
        shownPath={pathIds === undefined ? null : shownPath}
        onShowStep={(id) => {
          setSelected(new Set([id]));
          setStatus(selectionSaid([id]));
          toHeading();
        }}
        onShowPath={setShownPath}
        catalog={catalog.data?.nodes ?? []}
        focusHeading={issuesFocus}
        onFix={(fix) => {
          applyFix(fix, 'panel');
        }}
        onNextProblem={() => {
          const next = nextProblem(definition, checks.issues, only?.id ?? null);
          if (next === null) {
            setStatus('No step has a problem.');
            return;
          }
          setSelected(new Set([next]));
          const c = counts.get(next);
          setStatus(c === undefined ? `Step ${next}.` : `Step ${next}: ${countLabel(c)}.`);
          toHeading();
        }}
      />
      <ComparePanel
        workflowId={props.workflowId}
        draft={definition}
        onRestore={(old, id) => {
          const result = restoreStep(definition, old, id);
          apply(result, result.said ?? `Restored ${id}.`, [id]);
          // The Restore button goes with its ghost; focus moves to the restored step's actions.
          if (result.ok) toHeading();
        }}
      />
      <TestPanel
        definition={definition}
        saved={saved}
        workflowId={props.workflowId}
        selected={only?.id ?? null}
        result={simulation}
        onResult={(next) => {
          setSimulation(next);
          // A newer result from any button replaces the code editor's failed run.
          if (next !== null) setSimAskFailed(false);
        }}
        ask={simAsk}
        onBusyChange={setSimBusy}
        onAskSettled={(ok) => {
          setSimAskFailed(!ok);
        }}
      />
      <Narration definition={definition} names={typeNames} />
      <PublishDialog
        open={publishing}
        workflowId={props.workflowId}
        saved={saved}
        definition={definition}
        undoSave={undoSave}
        checks={checks}
        names={typeNames}
        badges={badges}
        stepNames={names}
        onCancel={() => {
          setPublishing(false);
        }}
        onSaved={setSaved}
        onPublished={() => {
          setPublishing(false);
          // The handler as saved is now the starting point; the query reads it back.
          setUndoEdits(null);
          setStatus(
            'Published. New runs from triggers and hooks use this version; runs already started keep the one they began with.',
          );
        }}
      />
      <BuilderPalette
        open={builderDialog}
        commands={
          builderDialog === 'palette'
            ? builderCommands({
                steps,
                where: addTarget === null ? null : shortWhere(addTarget),
                canUndo: canUndo(history),
                canRedo: canRedo(history),
                selected: picked.length,
              })
            : []
        }
        notice={paletteNotice}
        onOpenChange={setBuilderDialog}
        onRun={runCommand}
      />
      <StepPalette
        open={palette !== null}
        where={palette === null ? '' : whereOf(palette)}
        steps={steps}
        notice={paletteNotice}
        returnFocus={dialogReturn}
        onCancel={() => {
          setPalette(null);
        }}
        onPick={(type) => {
          if (palette !== null) insert(palette, type);
          setDialogReturn(false);
          setPalette(null);
          toHeading();
        }}
      />
      <FormDialog
        open={deleting !== null}
        title={picked.length === 1 ? 'Delete step' : 'Delete steps'}
        description="A condition's way in goes on through the branch you keep. Steps only the other branch reached are deleted with it. Undo brings them back."
        submit="Delete"
        returnFocus={dialogReturn}
        onCancel={() => {
          setDeleting(null);
        }}
        onSubmit={() => {
          if (deleting !== null) remove(deleting);
          setDialogReturn(false);
          setDeleting(null);
          toHeading();
        }}
      >
        {Object.entries(deleting ?? {}).map(([id, choice]) => (
          <fieldset key={id} className="m-0 grid gap-1 border-0 p-0">
            <legend className="mb-1 text-sm font-medium">{`Branches of ${id}`}</legend>
            {CHOICES.map((c) => (
              <label key={c.value} className="flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  name={`branch-${id}`}
                  value={c.value}
                  checked={choice === c.value}
                  onChange={() => {
                    setDeleting((d) => (d === null ? d : { ...d, [id]: c.value }));
                  }}
                />
                {c.label}
              </label>
            ))}
          </fieldset>
        ))}
      </FormDialog>
    </div>
  );
}
