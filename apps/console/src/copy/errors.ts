/*
 * What each run error means for the person reading it (REQ-308): what happened, what is safe,
 * what to do, and one action. The code and the engine's message go under "Technical details".
 * Nothing here offers to retry a step: a failed run is re-run as a new run (REQ-230), so the
 * history of the first one stays as it was.
 */

/** The one action an error offers: open the failed step, open the workflow, or nothing. */
export type ErrorAction = 'step' | 'workflow' | 'none';

export interface ErrorEntry {
  readonly title: string;
  readonly safe: string;
  readonly next: string;
  readonly action: ErrorAction;
}

// Only steps that change something carry a step key (side effects, D-004); a read has none.
const KEY_SAFE =
  'A step that changes something sends its step key on every try, so a service that honours the key acted on it at most once.';
// Sent and possibly acted on, but the answer was thrown away.
const SENT_SAFE = `The request was sent, so the service may have acted, but its answer was not used. ${KEY_SAFE}`;
// The cancel path closes an open send by re-sending it with the key it already stored.
const IN_FLIGHT = 'A step that was mid-send is finished once more with its stored step key.';

export const RUN_ERRORS: Readonly<Record<string, ErrorEntry>> = {
  max_steps_exceeded: {
    title: 'The run reached its step cap and stopped.',
    safe: 'Steps that ran are recorded. No further step ran.',
    next: 'Look for steps that keep repeating. If the work really needs more steps, raise the most steps a run may take in the workflow.',
    action: 'workflow',
  },
  max_reclaims_exceeded: {
    title: 'The run was picked up after a worker stopped too many times, so Relay stopped it.',
    safe: `A reclaimed step is sent again with the same step key. ${KEY_SAFE}`,
    next: 'Check the worker logs for what keeps stopping it, then re-run.',
    action: 'step',
  },
  snapshot_mismatch: {
    title: 'The workflow version this run started on no longer matches what was stored.',
    safe: 'No further step ran.',
    next: 'Re-run it, so it starts on the version published now.',
    action: 'workflow',
  },
  template_unresolved: {
    title: 'A step referred to data that the run does not have.',
    safe: 'The step did not run.',
    next: 'Check the field names the step reads against the trigger input and earlier outputs.',
    action: 'step',
  },
  approval_required: {
    title: 'A step that needs approval came up without an approved decision before it.',
    safe: 'The step did not run.',
    next: 'Add an approval step before it in the workflow.',
    action: 'workflow',
  },
  ai_output_invalid: {
    title: "The AI's answer didn't match the allowed options, twice.",
    safe: 'Relay asked once more with the problems listed, then stopped, so nothing acted on a bad answer.',
    next: 'Look at both answers in the step, then tighten the prompt or the options.',
    action: 'step',
  },
  ai_token_cap: {
    title: 'The AI step used more tokens than its limit allows.',
    safe: 'The answer was not used.',
    next: 'Shorten the input the step sends, or raise its token limit.',
    action: 'step',
  },
  ai_budget_exceeded: {
    title: 'An AI budget had no room left for this step.',
    safe: 'The step stopped before calling the model, so nothing was spent.',
    next: 'Raise the budget the error names in AI budgets, or wait for the next month.',
    action: 'step',
  },
  ai_model_not_allowed: {
    title: "This AI step asks for a model the worker doesn't allow.",
    safe: 'The step stopped before calling the model, so nothing was spent.',
    next: 'Ask an operator to put the model back on the allowlist, or re-run: a new run uses the current model choices.',
    action: 'step',
  },
  response_too_large: {
    title: "The service's answer was larger than Relay accepts.",
    safe: SENT_SAFE,
    next: 'Ask the service for less data, or point the step at a smaller endpoint.',
    action: 'step',
  },
  upstream_timeout: {
    title: "The service didn't answer in time, after every retry.",
    safe: KEY_SAFE,
    next: 'Check whether the service is up and how long it takes, then re-run.',
    action: 'step',
  },
  upstream_network: {
    title: "Relay couldn't reach the service, after every retry.",
    safe: `A dropped connection can happen after the request arrived. ${KEY_SAFE}`,
    next: 'Check the address and that the service is up, then re-run.',
    action: 'step',
  },
  upstream_http: {
    title: 'The service answered with an error.',
    safe: KEY_SAFE,
    next: "Read the service's answer in the step, fix the cause, then re-run.",
    action: 'step',
  },
  upstream_invalid_response: {
    title: "The service's answer wasn't in the shape the step expects.",
    safe: SENT_SAFE,
    next: "Compare the service's answer in the step with what the step expects.",
    action: 'step',
  },
  invalid_comparison: {
    title: "A condition compared values that can't be compared.",
    safe: 'No branch was taken.',
    next: 'Check the types of both sides of the condition, for example text against a number.',
    action: 'step',
  },
  invalid_url: {
    title: 'A step built an address that is not a valid URL.',
    safe: 'Nothing was sent.',
    next: 'Check the URL and the data filled into it.',
    action: 'step',
  },
  invalid_request: {
    title: "A step's settings were not valid when the run reached it.",
    safe: 'The step did not run.',
    next: "Check the step's settings and the data filled into them.",
    action: 'step',
  },
  destination_blocked: {
    title: 'A step tried to call an address that this Relay is not allowed to reach.',
    safe: 'Nothing was sent.',
    next: 'Use an allowed address, or ask an admin to allow this one.',
    action: 'workflow',
  },
  ai_input_flagged: {
    title: "The AI step's input matched the workflow's injection guard, so the step was blocked.",
    safe: 'The model was not called and nothing was sent.',
    next: 'Open the step to see which rules matched, check the input that triggered the run, then re-run with clean input.',
    action: 'step',
  },
  ai_run_key_missing: {
    title:
      "The AI step calls one of the workspace's AI routes, but the workspace has no run key Relay can use.",
    safe: 'The model was not called and nothing was sent.',
    next: 'Ask an admin to mint the run key under AI routes, then re-run.',
    action: 'workflow',
  },
  ai_key_required: {
    title:
      "The AI step needs a model key, and neither the workspace nor the organization's plan provides one.",
    safe: 'The model was not called and nothing was sent.',
    next: 'Ask an admin to add an AI route with its own key, or an org owner to move to a plan that includes AI, then re-run.',
    action: 'workflow',
  },
  code_error: {
    title: "A code step's program failed or returned something its output schema does not allow.",
    safe: 'The code runs in a sandbox with no network, so it sent nothing.',
    next: 'Open the step to see the reason and stack trace, fix the code or its output schema, then re-run.',
    action: 'step',
  },
  no_route_matched: {
    title: 'A routing step found no route for this input, and it has no default route.',
    safe: 'A routing step sends nothing, so nothing was sent.',
    next: 'Add a case for this input shape or a default route, publish, then re-run.',
    action: 'workflow',
  },
  invalid_routing: {
    title: "A routing step's settings no longer pass the publish check.",
    safe: 'A routing step sends nothing, so nothing was sent.',
    next: "Fix the step's routing cases, publish, then re-run.",
    action: 'workflow',
  },
  wait_timed_out: {
    title: 'A wait for an event ran out of time before the event arrived.',
    safe: 'Steps after the wait did not run.',
    next: 'Check that the sender posts the event with the same name and key, or set the step to continue on timeout, then re-run.',
    action: 'step',
  },
  child_run_failed: {
    title: 'A workflow this run called failed or was cancelled.',
    safe: 'Steps after the call did not run. What the called run sent is on its own trace.',
    next: 'Open the called run to see why it ended, fix it, then re-run, or set the step to continue when the called run fails.',
    action: 'step',
  },
  child_run_refused: {
    title: "A workflow this run called couldn't start.",
    safe: 'No called run started, so it sent nothing.',
    next: 'Publish the called workflow in this workspace, or point the step at one that is, then re-run.',
    action: 'workflow',
  },
  child_run_timed_out: {
    title: 'A workflow this run called did not end before the step timed out.',
    safe: 'Steps after the call did not run, and the called run was cancelled.',
    next: "Raise the step's timeout, or look at why the called run takes this long, then re-run.",
    action: 'step',
  },
  invalid_email: {
    title: "An email step's address, subject or text didn't pass its checks.",
    safe: 'Nothing was sent.',
    next: 'Make the recipient one plain address and the subject non-empty, then re-run.',
    action: 'workflow',
  },
  recipient_not_allowed: {
    title: "An email step's recipient is outside the domains this Relay may email.",
    safe: 'Nothing was sent.',
    next: 'Send to an allowed domain, or ask an operator to add it, then re-run.',
    action: 'workflow',
  },
  email_unavailable: {
    title: 'The worker that ran this email step has no email transport set up.',
    safe: 'Nothing was sent.',
    next: 'Ask an operator to set up email on every worker, then re-run.',
    action: 'none',
  },
  invalid_attachment: {
    title:
      "An email step's attachment has a bad name or URL, or the files are over 10 MiB together.",
    safe: 'Nothing was sent.',
    next: 'Fix the attachment in the workflow, or send smaller files, then re-run.',
    action: 'workflow',
  },
  operation_unavailable: {
    title:
      "Relay couldn't read the imported operation this step calls, or it isn't in the workspace any more.",
    safe: 'Nothing was sent.',
    next: 'If Relay was briefly unavailable, re-run. Otherwise pick the operation again in the builder.',
    action: 'workflow',
  },
  invalid_params: {
    title:
      "The values for an imported operation or a knowledge base search didn't fit what the step allows.",
    safe: 'Nothing was sent.',
    next: 'Fix the values in the workflow, or in the data that fills them, then re-run.',
    action: 'step',
  },
  knowledge_base_unavailable: {
    title:
      'The knowledge base this step searches is missing, or was filled with another embedding model.',
    safe: 'Nothing was sent.',
    next: 'Make the base again or upload its documents under the current model, then re-run.',
    action: 'workflow',
  },
  not_in_plan: {
    title: "This step's type isn't part of your organization's plan.",
    safe: 'Nothing was sent.',
    next: 'Ask an org owner to change the plan, or take the step out of the workflow, then re-run.',
    action: 'workflow',
  },
  plan_limit_reached: {
    title: "Your organization's AI spend reached its plan's monthly limit.",
    safe: 'The step stopped before calling the model, so nothing was spent.',
    next: 'Wait for the next month, or ask an org owner to move to a larger plan, then re-run.',
    action: 'none',
  },
  plan_limit_unreadable: {
    title: "Your organization's plan has an AI spend limit Relay can't read.",
    safe: 'The step stopped before calling the model, so nothing was spent.',
    next: "Ask the platform operator to correct the plan's AI spend limit, then re-run.",
    action: 'none',
  },
  output_mismatch: {
    title: 'An imported operation answered, but not in the shape its spec describes.',
    safe: SENT_SAFE,
    next: "Check the service's side and the integration's spec version before you re-run.",
    action: 'step',
  },
  secret_unavailable: {
    title: 'A step needed a secret that Relay could not read.',
    safe: 'Nothing was sent.',
    next: 'Check that the secret exists and the secret store is reachable, then re-run.',
    action: 'step',
  },
  secret_revoked: {
    title: 'A step needed a secret that has been revoked.',
    safe: 'Nothing was sent.',
    next: 'Add a new version of the secret, then re-run.',
    action: 'workflow',
  },
  connection_disabled: {
    title: 'A step used a connection that an admin has disabled.',
    safe: 'Nothing was sent.',
    next: 'Enable the connection, or point the step at another one, then re-run.',
    action: 'workflow',
  },
  connection_unusable: {
    title: "A step used a connection in a place it can't fill.",
    safe: 'Nothing was sent.',
    next: 'Open the step to see which header and connection type disagree, fix the workflow, then re-run.',
    action: 'workflow',
  },
  connection_token_failed: {
    title: "A step's OAuth2 connection couldn't get an access token from its provider.",
    safe: "Nothing was sent to the step's own address.",
    next: "Check the connection's client id, secret and token URL, or wait for the provider, then re-run.",
    action: 'none',
  },
  connection_consent_required: {
    title: "A step's OAuth2 connection needs someone to connect it again.",
    safe: "Nothing was sent to the step's own address.",
    next: 'Connect the account again from Integrations, then re-run.',
    action: 'none',
  },
  approval_rejected: {
    title: 'Someone rejected the approval, so the run stopped.',
    safe: 'Steps after the approval did not run. The decision is recorded with who made it.',
    next: 'Nothing to fix. Start a new run if the request changes.',
    action: 'none',
  },
  cancelled: {
    title: 'The run was cancelled.',
    safe: `Steps after the cancel did not run. ${IN_FLIGHT} The cancel is recorded with who made it.`,
    next: 'Nothing to fix. Start a new run if the work is still needed.',
    action: 'none',
  },
  run_timeout: {
    title: 'The run went past its time limit, so Relay cancelled it.',
    safe: `Steps that finished are recorded and no new step started. ${IN_FLIGHT}`,
    next: 'Find the slow step in the timeline, or raise the timeout in the workflow.',
    action: 'workflow',
  },
  queue_ttl_expired: {
    title: 'The run waited in the queue longer than it may, so Relay cancelled it.',
    safe: 'No further step ran.',
    next: 'Check that workers are running and keeping up, then start a new run.',
    action: 'none',
  },
};

const UNKNOWN: ErrorEntry = {
  title: 'The run stopped with an error Relay has no description for.',
  safe: 'No further step ran.',
  next: 'Open the failed step and read the technical details.',
  action: 'step',
};

/** The entry for a run's error code; an unknown code gets a plain fallback. */
export function explainRunError(code: string): ErrorEntry {
  return RUN_ERRORS[code] ?? UNKNOWN;
}

/**
 * The step cap in plain words, beside its title (G7f walkthrough, #786): people read "step cap"
 * as jargon, so the hero says how many steps ran and what that usually means.
 */
export function stepCapPlain(maxSteps: number): string {
  return `This run stopped after ${String(maxSteps)} steps, the most this workflow allows. It may be stuck in a loop.`;
}
