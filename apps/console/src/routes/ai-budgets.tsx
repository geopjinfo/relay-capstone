import type { AiBudget, AiBudgetScope } from '@relay/contract';
import { useId, useState, type JSX, type SubmitEvent } from 'react';
import {
  BUDGET_SCOPES,
  budgetDollars,
  budgetKey,
  budgetName,
  budgetUpdateOf,
  sortBudgets,
} from '../app/ai-settings.js';
import { hrefFor } from '../app/router.js';
import { Button } from '../components/button.js';
import { ConfirmDialog } from '../components/confirm-dialog.js';
import { Panel, PANEL_LIST, PANEL_PAD, PANEL_ROW } from '../components/panel.js';
import { Time } from '../components/time.js';
import { useAiBudgets } from '../hooks/use-ai-settings.js';
import { useWorkflows } from '../hooks/use-workflows.js';
import { HINT, Problem, problemOf } from './ai-fields.js';
import { SETTINGS_INPUT, SETTINGS_LABEL, SettingsReadState, refusal } from './settings-controls.js';

/** How far into its limit a budget is, for the meter; null when there's nothing to measure. */
function budgetShare(budget: AiBudget): { value: number; max: number } | null {
  if (budget.spent_micros === null) return null;
  const max = Number(budget.limit_micros);
  if (!(max > 0)) return null;
  return { value: Math.min(Number(budget.spent_micros), max), max };
}

function BudgetCard(props: {
  budget: AiBudget;
  writable: boolean;
  removing: boolean;
  onRemove: (budget: AiBudget) => void;
}): JSX.Element {
  const id = useId();
  const { budget } = props;
  const name = budgetName(budget);
  const share = budgetShare(budget);
  return (
    <li className={PANEL_ROW}>
      <article aria-labelledby={`${id}-title`} className="grid gap-2">
        <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <h3 id={`${id}-title`} className="m-0 text-sm font-medium">
            {name}
          </h3>
          <dl className="m-0 flex flex-wrap gap-x-4 gap-y-1 text-sm">
            {budget.spent_micros !== null && (
              <div className="flex gap-1.5">
                <dt className="text-fg-muted">Spent this month</dt>
                <dd className="m-0 font-mono">{budgetDollars(budget.spent_micros)}</dd>
              </div>
            )}
            <div className="flex gap-1.5">
              <dt className="text-fg-muted">Limit</dt>
              <dd className="m-0 font-mono">{budgetDollars(budget.limit_micros)}</dd>
            </div>
          </dl>
        </div>
        {share !== null && (
          // A native meter: its high mark at 80% matches the warning, and it needs no inline style.
          <meter
            aria-label={`${name} spent`}
            className="h-1.5 w-full"
            min={0}
            max={share.max}
            high={share.max * 0.8}
            optimum={0}
            value={share.value}
          />
        )}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="m-0 text-sm text-fg-muted">
            Set <Time value={budget.updated_at} />
            {budget.updated_by === null ? '' : ` by ${budget.updated_by}`}
          </p>
          {props.writable && (
            <Button
              variant="ghost"
              // Not disabled: the closed dialog hands focus back here, and a refusal shows beside it.
              aria-disabled={props.removing}
              onClick={() => {
                if (props.removing) return;
                props.onRemove(budget);
              }}
            >
              Remove budget
            </Button>
          )}
        </div>
      </article>
    </li>
  );
}

function SetBudget(props: { save: ReturnType<typeof useAiBudgets>['save'] }): JSX.Element {
  const id = useId();
  const workflows = useWorkflows();
  const [scope, setScope] = useState<AiBudgetScope>('workspace');
  const [workflowId, setWorkflowId] = useState('');
  const [amount, setAmount] = useState('');
  const [problem, setProblem] = useState<{ field: string; message: string } | null>(null);
  const [status, setStatus] = useState('');
  const { save } = props;

  function submit(event: SubmitEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (save.isPending) return;
    setStatus('');
    const draft = budgetUpdateOf({ scope, workflowId, amount });
    if (!draft.ok) {
      setProblem({ field: draft.field, message: draft.message });
      setStatus(draft.message);
      document.getElementById(`${id}-${draft.field}`)?.focus();
      return;
    }
    setProblem(null);
    const name = budgetName({ scope, workflow_id: draft.update.workflow_id ?? null });
    save.mutate(draft.update, {
      onSuccess: () => {
        setAmount('');
        setStatus(`Saved. ${name} is now ${budgetDollars(draft.update.limit_micros)}.`);
      },
      onError: (error) => {
        setStatus(`Could not save the budget. ${refusal(error, 'Try again.')}`);
      },
    });
  }

  const workflow = problemOf(id, problem, 'workflow');
  const money = problemOf(id, problem, 'amount');
  return (
    <Panel titleId={`${id}-title`} title="Set a budget">
      <form aria-labelledby={`${id}-title`} className="grid gap-3" noValidate onSubmit={submit}>
        <label className={SETTINGS_LABEL}>
          Applies to
          <select
            className={`${SETTINGS_INPUT} min-h-8`}
            value={scope}
            onChange={(event) => {
              const next = event.currentTarget.value;
              if (next !== 'workspace' && next !== 'workflow' && next !== 'run') return;
              setScope(next);
              setProblem(null);
              setStatus('');
            }}
          >
            {Object.entries(BUDGET_SCOPES).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        {scope !== 'workspace' && (
          <>
            <label className={SETTINGS_LABEL}>
              {scope === 'run' ? 'Workflow (leave empty for every workflow)' : 'Workflow'}
              <input
                id={`${id}-workflow`}
                className={SETTINGS_INPUT}
                value={workflowId}
                list={`${id}-workflows`}
                maxLength={512}
                autoComplete="off"
                {...workflow.attrs}
                onChange={(event) => {
                  setWorkflowId(event.currentTarget.value);
                }}
              />
            </label>
            <datalist id={`${id}-workflows`}>
              {(workflows.data ?? []).map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </datalist>
            <Problem id={id} field="workflow" message={workflow.message} />
          </>
        )}
        <label className={SETTINGS_LABEL}>
          Amount in dollars
          <input
            id={`${id}-amount`}
            className={SETTINGS_INPUT}
            value={amount}
            inputMode="decimal"
            autoComplete="off"
            {...money.attrs}
            onChange={(event) => {
              setAmount(event.currentTarget.value);
            }}
          />
        </label>
        <Problem id={id} field="amount" message={money.message} />
        <p className={HINT}>
          Budgets nest: a workflow&apos;s budget is at most the workspace&apos;s, and a run cap at
          most the budgets it spends inside.
        </p>
        <Button type="submit" className="justify-self-start" disabled={save.isPending}>
          Save budget
        </Button>
        <p role="status" className="m-0 empty:hidden">
          {status}
        </p>
      </form>
    </Panel>
  );
}

/** Admin > AI budgets (REQ-417, REQ-438, D-2489): the month's budgets and the form to set one. */
export function Budgets({ writable }: { writable: boolean }): JSX.Element {
  const { budgets, save, remove } = useAiBudgets();
  const [removing, setRemoving] = useState<AiBudget | null>(null);
  const [status, setStatus] = useState('');
  const statusId = useId();
  if (budgets.data === undefined)
    return (
      <Panel titleId="ai-budgets-title" title="Budgets">
        <SettingsReadState
          query={budgets}
          forbidden="Your role can't read AI budgets."
          unavailable="AI budgets are unavailable in this environment."
        />
      </Panel>
    );
  const list = sortBudgets(budgets.data.budgets);
  return (
    <>
      <Panel
        titleId="ai-budgets-title"
        title="Budgets"
        flush
        actions={
          <a href={hrefFor({ name: 'ai_usage' })} className="text-sm">
            See usage
          </a>
        }
      >
        {budgets.isError && <SettingsReadState query={budgets} />}
        <p className={`${PANEL_PAD} m-0 border-b border-border text-sm text-fg-muted`}>
          This month began <Time value={budgets.data.month_start} /> (UTC).
        </p>
        {list.length === 0 ? (
          <p className={`${PANEL_PAD} m-0`}>
            No budgets yet. Until one is set, AI steps aren&apos;t held to a limit.
          </p>
        ) : (
          <ul className={PANEL_LIST} role="list">
            {list.map((budget) => (
              <BudgetCard
                key={`${budget.scope}:${budget.workflow_id ?? ''}`}
                budget={budget}
                writable={writable}
                removing={remove.isPending}
                onRemove={(chosen) => {
                  setStatus('');
                  setRemoving(chosen);
                }}
              />
            ))}
          </ul>
        )}
        <p
          id={statusId}
          role="status"
          tabIndex={-1}
          className={`${PANEL_PAD} m-0 border-t border-border empty:hidden`}
        >
          {status}
        </p>
        {!writable && (
          <p className={`${PANEL_PAD} m-0 border-t border-border`}>
            Only admins and owners change budgets.
          </p>
        )}
      </Panel>
      {writable && <SetBudget save={save} />}
      <ConfirmDialog
        copy={
          removing === null
            ? null
            : {
                title: `Remove the ${budgetName(removing).toLowerCase()}?`,
                description:
                  'Spend inside it is then held only by the budgets above it. The change is recorded in the audit log.',
                confirm: 'Remove budget',
                destructive: true,
              }
        }
        onCancel={() => {
          setRemoving(null);
        }}
        onConfirm={() => {
          if (removing === null) return;
          const name = budgetName(removing);
          setRemoving(null);
          remove.mutate(budgetKey(removing), {
            onSuccess: () => {
              setStatus(`Removed the ${name.toLowerCase()}.`);
              // The removed budget's card took the dialog's return target with it.
              requestAnimationFrame(() => {
                document.getElementById(statusId)?.focus();
              });
            },
            onError: (error) => {
              setStatus(`Could not remove the budget. ${refusal(error, 'Try again.')}`);
            },
          });
        }}
      />
    </>
  );
}
