import { useId, type JSX } from 'react';
import type { RouteVersion } from '../api/ai-settings.js';

const NONE = '';

/**
 * Which workspace route an AI step calls (REQ-416 part four). "Worker's model" leaves the step
 * out of `ai_routes`. A route retired since it was picked stays listed so the select never
 * hides what the draft holds; publish still accepts it, and the run fails when it calls it.
 */
export function StepRoutePicker(props: {
  value: string | null;
  routes: readonly RouteVersion[] | undefined;
  failed: boolean;
  onChange: (route: string | null) => void;
}): JSX.Element {
  const id = useId();
  const live = (props.routes ?? []).filter((r) => !r.retired).map((r) => r.alias);
  const held = props.value !== null && !live.includes(props.value);
  const options = held && props.value !== null ? [...live, props.value] : live;
  // Only a route the list says is retired is called retired; while it loads, or if it failed,
  // the held route is just its name.
  const retired = (alias: string) =>
    props.routes?.some((r) => r.alias === alias && r.retired) === true;
  // A route the loaded list doesn't have at all was deleted or never existed here.
  const missing = (alias: string) =>
    props.routes !== undefined && !props.routes.some((r) => r.alias === alias);
  return (
    <div className="grid gap-1 text-sm">
      <label htmlFor={id} className="font-medium">
        Route
      </label>
      <select
        id={id}
        className="min-h-8 min-w-0"
        value={props.value ?? NONE}
        aria-describedby={`${id}-help`}
        onChange={(e) => {
          const next = e.currentTarget.value;
          props.onChange(next === NONE ? null : next);
        }}
      >
        <option value={NONE}>Worker&apos;s model</option>
        {options.map((alias) => (
          <option key={alias} value={alias}>
            {retired(alias)
              ? `${alias} (retired)`
              : missing(alias)
                ? `${alias} (not found)`
                : alias}
          </option>
        ))}
      </select>
      <p id={`${id}-help`} className="m-0 text-xs text-fg-muted">
        {props.failed
          ? "This workspace's routes didn't load. The step keeps the route it has."
          : props.value !== null && missing(props.value)
            ? `${props.value} isn't a route in this workspace: runs that reach this step will fail. Pick another route.`
            : props.value !== null && retired(props.value)
              ? `${props.value} is retired: runs that reach this step will fail. Pick another route.`
              : 'A route picks the models and fallbacks this step calls, with the workspace run key.'}
      </p>
    </div>
  );
}
