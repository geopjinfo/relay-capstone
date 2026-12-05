import { useId, type JSX } from 'react';
import type { CatalogNode, WorkflowDefinition } from '@relay/contract';
import { Button } from '../components/button.js';
import { fixesFor, type Fix } from './fixes.js';
import type { Issue } from './issues.js';

const SMALL = 'px-2! py-0.5! text-xs';

/** "To fix" blocks publish; "To check" is a warning or a suggestion publish allows. */
export const severityWord = (issue: Issue): string =>
  issue.severity === 'error' ? 'To fix' : 'To check';

/** A finding's one or two fixes as buttons, worked out against the definition on screen. */
export function FixButtons(props: {
  issue: Issue;
  definition: WorkflowDefinition;
  catalog: readonly CatalogNode[];
  onFix: (fix: Fix) => void;
}): JSX.Element | null {
  const fixes = fixesFor(props.definition, props.issue, props.catalog);
  if (fixes.length === 0) return null;
  return (
    <span className="flex flex-wrap gap-1">
      {fixes.map((fix) => (
        <Button
          key={fix.label}
          variant="secondary"
          className={SMALL}
          onClick={() => {
            props.onFix(fix);
          }}
        >
          {fix.label}
        </Button>
      ))}
    </span>
  );
}

/**
 * Every finding of the last check on the selected step (REQ-516), each with its fixes. A param's
 * finding also shows under its field; this list is where all of them can be fixed from.
 */
export function StepIssues(props: {
  nodeId: string;
  issues: readonly Issue[];
  definition: WorkflowDefinition;
  catalog: readonly CatalogNode[];
  onFix: (fix: Fix) => void;
}): JSX.Element | null {
  const id = useId();
  const mine = props.issues.filter((i) => i.node_id === props.nodeId);
  if (mine.length === 0) return null;
  // Errors first: they're what stands between the step and publish.
  const sorted = [
    ...mine.filter((i) => i.severity === 'error'),
    ...mine.filter((i) => i.severity !== 'error'),
  ];
  return (
    <section aria-labelledby={id} className="grid gap-1 text-sm">
      <h3 id={id} className="m-0 text-sm">
        Issues on this step
      </h3>
      <ul className="m-0 grid gap-2 pl-4 text-xs">
        {sorted.map((issue) => (
          <li key={issue.key} className="grid gap-1">
            <span className={issue.severity === 'error' ? 'text-danger-text' : ''}>
              {`${severityWord(issue)}: ${issue.message}${issue.field === null ? '' : ` (${issue.field})`}`}
            </span>
            <FixButtons
              issue={issue}
              definition={props.definition}
              catalog={props.catalog}
              onFix={props.onFix}
            />
          </li>
        ))}
      </ul>
    </section>
  );
}
