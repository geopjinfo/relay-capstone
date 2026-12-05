import { useEffect, useId, useRef, useState, type JSX } from 'react';
import type { CatalogNode, WorkflowDefinition } from '@relay/contract';
import { Button } from '../components/button.js';
import type { Fix } from './fixes.js';
import type { Issue, Severity } from './issues.js';
import { FixButtons } from './step-issues.js';
import type { Checks } from './use-validation.js';

const SMALL = 'px-2! py-0.5! text-xs';
const GROUPS: readonly { severity: Severity; title: string }[] = [
  { severity: 'error', title: 'Blocks publish' },
  { severity: 'warning', title: 'Publish allows these, but check them' },
  { severity: 'lint', title: 'Suggestions' },
];
const APPROVAL_PATH = new Set(['approval_path_missing', 'approval_already_used']);

/** Where an issue points, in words: the step and the field, or the workflow's own setting. */
export function whereOf(issue: Issue): string {
  const field = issue.field === null ? '' : ` · ${issue.field}`;
  if (issue.node_id !== null) return `Step ${issue.node_id}${field}`;
  return issue.field === null ? 'Workflow' : `Workflow · ${issue.field}`;
}

/** One line on the state of the checks, for the panel and the publish dialog. */
export function checksSummary(checks: Checks): string {
  if (checks.status === 'unavailable')
    return "This server doesn't offer checks while you edit. Publish still checks the definition and refuses it if it's wrong.";
  if (checks.status === 'failed') return "The last check didn't run.";
  const fix = checks.issues.filter((i) => i.severity === 'error').length;
  const check = checks.issues.length - fix;
  const prefix = checks.status === 'checking' ? 'Checking… ' : '';
  if (fix === 0 && check === 0) return `${prefix}No issues found.`;
  const parts = [
    fix > 0 ? `${String(fix)} to fix before publishing` : '',
    check > 0 ? `${String(check)} to check` : '',
  ].filter((p) => p !== '');
  return `${prefix}${parts.join(', ')}.`;
}

/**
 * The Issues drawer (REQ-323): every finding of the last check, grouped by what it means for
 * publish, each with a way to its step and its one-click fixes (REQ-516). An approval-path warning
 * can also show the run it describes on the canvas. Next problem walks the flagged steps.
 */
export function IssuesPanel(props: {
  checks: Checks;
  definition: WorkflowDefinition;
  shownPath: string | null;
  onShowStep: (id: string) => void;
  onShowPath: (key: string | null) => void;
  catalog: readonly CatalogNode[];
  /** Bumped to focus the heading after a fix that selects no step, since its button is gone. */
  focusHeading?: number;
  onFix: (fix: Fix) => void;
  onNextProblem: () => void;
}): JSX.Element {
  const { checks, definition } = props;
  const [open, setOpen] = useState(false);
  const id = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const focusAsked = props.focusHeading ?? 0;
  useEffect(() => {
    if (focusAsked > 0) heading.current?.focus();
  }, [focusAsked]);
  const ids = new Set(definition.nodes.map((n) => n.id));
  return (
    <section aria-labelledby={`${id}-title`} className="grid gap-2 rounded-control border p-3">
      <h2 id={`${id}-title`} ref={heading} tabIndex={-1} className="m-0 text-base">
        Issues
      </h2>
      <p className="m-0 text-sm">{checksSummary(checks)}</p>
      <div className="flex flex-wrap gap-1">
        {checks.status === 'failed' && (
          <Button variant="secondary" className={SMALL} onClick={checks.retry}>
            Check again
          </Button>
        )}
        {checks.issues.some((i) => i.node_id !== null) && (
          <Button variant="secondary" className={SMALL} onClick={props.onNextProblem}>
            Next problem
          </Button>
        )}
        {checks.issues.length > 0 && (
          <Button
            variant="secondary"
            className={SMALL}
            aria-expanded={open}
            aria-controls={`${id}-list`}
            onClick={() => {
              setOpen((v) => !v);
            }}
          >
            {open ? 'Hide issues' : `Show issues (${String(checks.issues.length)})`}
          </Button>
        )}
      </div>
      <div id={`${id}-list`} hidden={!open || checks.issues.length === 0} className="grid gap-3">
        {GROUPS.map(({ severity, title }) => {
          const group = checks.issues.filter((i) => i.severity === severity);
          if (group.length === 0) return null;
          return (
            <section key={severity} aria-labelledby={`${id}-${severity}`} className="grid gap-1">
              <h3 id={`${id}-${severity}`} className="m-0 text-sm">
                {`${title} (${String(group.length)})`}
              </h3>
              <ul className="m-0 grid gap-2 pl-5 text-sm">
                {group.map((issue) => {
                  const target = issue.node_id;
                  const onPath = APPROVAL_PATH.has(issue.code) && issue.path_node_ids !== undefined;
                  const shown = props.shownPath === issue.key;
                  return (
                    <li key={issue.key} className="grid gap-1">
                      <span>{issue.message}</span>
                      <span className="text-xs text-fg-muted">{whereOf(issue)}</span>
                      <span className="flex flex-wrap gap-1">
                        {target !== null && ids.has(target) && (
                          <Button
                            variant="secondary"
                            className={SMALL}
                            onClick={() => {
                              props.onShowStep(target);
                            }}
                          >
                            {`Show step ${target}`}
                          </Button>
                        )}
                        {onPath && (
                          <Button
                            variant="secondary"
                            className={SMALL}
                            aria-pressed={shown}
                            onClick={() => {
                              props.onShowPath(shown ? null : issue.key);
                            }}
                          >
                            Show the path
                          </Button>
                        )}
                        <FixButtons
                          issue={issue}
                          definition={definition}
                          catalog={props.catalog}
                          onFix={props.onFix}
                        />
                      </span>
                    </li>
                  );
                })}
              </ul>
            </section>
          );
        })}
      </div>
    </section>
  );
}
