import { useId, useState, type JSX } from 'react';
import type { IntegrationOperation } from '@relay/contract';
import { plainText } from '@relay/contract/narrate';
import {
  authOptions,
  connectionFor,
  withConnection,
  withoutHeaders,
  type AuthNeed,
} from './call-operation.js';
import type { CatalogConnection } from './use-idempotency.js';
import { FIELD_INPUT } from '../components/field.js';

// Which alternative the step's auth already fills, or -1 when none is filled.
function filledAlternative(alternatives: readonly (readonly AuthNeed[])[], auth: unknown): number {
  return alternatives.findIndex((alt) =>
    alt.every((need) => connectionFor(auth, need.header) !== null),
  );
}

function NeedSelect(props: {
  need: AuthNeed;
  auth: unknown;
  connections: readonly CatalogConnection[];
  loaded: boolean;
  onAuth: (auth: Record<string, unknown> | undefined) => void;
  onLeave: () => void;
}): JSX.Element {
  const id = useId();
  const { need } = props;
  // An api that doesn't send types yet offers every connection; publish and the worker still check.
  const fits = props.connections.filter(
    (c) => c.type === null || need.connectionTypes.includes(c.type),
  );
  const current = connectionFor(props.auth, need.header);
  // A connection set some other way stays shown, so the select never claims it's empty.
  const unlisted = current !== null && !fits.some((c) => c.name === current) ? current : null;
  return (
    <div className="grid gap-1">
      <label htmlFor={id} className="font-medium">
        {plainText(`${need.scheme} (${need.header} header)`)}
      </label>
      <select
        id={id}
        value={current ?? ''}
        onChange={(e) => {
          props.onAuth(withConnection(props.auth, need.header, e.target.value || null));
          props.onLeave();
        }}
        className={FIELD_INPUT}
      >
        <option value="">No connection</option>
        {unlisted !== null && (
          <option value={unlisted}>{plainText(`${unlisted} (not a matching connection)`)}</option>
        )}
        {fits.map((c) => (
          <option key={c.name} value={c.name}>
            {plainText(c.name)}
          </option>
        ))}
      </select>
      {props.loaded && fits.length === 0 && (
        <p className="m-0 text-xs text-fg-muted">
          {`No connection can carry this yet. An admin adds a ${need.connectionTypes.join(' or ')} connection that allows this operation's server.`}
        </p>
      )}
    </div>
  );
}

/**
 * Chooses the connections an imported operation is signed with (REQ-494): one per header the
 * spec's chosen security alternative needs, offering only connections of a type that carries it.
 */
export function AuthChooser(props: {
  operation: Pick<IntegrationOperation, 'security' | 'auth_schemes'>;
  auth: unknown;
  connectionsOn: boolean;
  connections: readonly CatalogConnection[];
  /** False until the connection list has loaded, so "none can carry this" doesn't flash. */
  connectionsLoaded: boolean;
  onAuth: (auth: Record<string, unknown> | undefined) => void;
  onLeave: () => void;
}): JSX.Element {
  const id = useId();
  const options = authOptions(props.operation);
  const alternatives = options.kind === 'choices' ? options.alternatives : [];
  const [choice, setPicked] = useState(0);
  // The choice stands while the auth fills it; otherwise the alternative the auth fills shows, so
  // an undo or a value set elsewhere appears under its own scheme. Alternatives can share a header.
  const filled = filledAlternative(alternatives, props.auth);
  const choiceFilled = (alternatives[choice] ?? []).every(
    (need) => connectionFor(props.auth, need.header) !== null,
  );
  const picked = filled === -1 || choiceFilled ? choice : filled;
  const chosen = alternatives[picked] ?? alternatives[0] ?? [];
  const choose = (next: number): void => {
    // Headers only the other alternatives need are cleared, so the step never signs twice.
    const keep = new Set((alternatives[next] ?? []).map((n) => n.header.toLowerCase()));
    const others = alternatives
      .flat()
      .map((n) => n.header)
      .filter((h) => !keep.has(h.toLowerCase()));
    setPicked(next);
    props.onAuth(withoutHeaders(props.auth, others));
    props.onLeave();
  };
  return (
    <section aria-labelledby={`${id}-auth`} className="grid gap-2 text-sm">
      <h4 id={`${id}-auth`} className="m-0 text-sm">
        Credentials
      </h4>
      {options.kind === 'none' && <p className="m-0">This operation needs no credentials.</p>}
      {options.kind === 'unknown' && (
        <p className="m-0">
          This version was imported before credentials were recorded. Importing the same spec again
          records them.
        </p>
      )}
      {options.kind === 'unsupported' && (
        <p className="m-0 text-danger-text">
          This operation needs credentials no connection type can carry, so its calls go out
          unsigned and the vendor will likely refuse them.
        </p>
      )}
      {options.kind === 'choices' && !props.connectionsOn && (
        <p className="m-0">
          This operation needs credentials, and connections are off, so its calls go unsigned. An
          admin turns on RELAY_CONNECTIONS to add them.
        </p>
      )}
      {options.kind === 'choices' && props.connectionsOn && (
        <>
          {options.optional && (
            <p className="m-0 text-xs text-fg-muted">
              The spec also allows calling it without credentials.
            </p>
          )}
          {alternatives.length > 1 && (
            <fieldset className="m-0 grid gap-1 border-0 p-0">
              <legend className="font-medium">Sign with</legend>
              {alternatives.map((alt, i) => (
                <label key={alt.map((n) => n.scheme).join('+')} className="flex gap-2">
                  <input
                    type="radio"
                    name={`${id}-alt`}
                    checked={i === picked}
                    onChange={() => {
                      choose(i);
                    }}
                  />
                  {plainText(alt.map((n) => n.scheme).join(' and '))}
                </label>
              ))}
            </fieldset>
          )}
          {chosen.map((need) => (
            <NeedSelect
              key={need.header}
              need={need}
              auth={props.auth}
              connections={props.connections}
              loaded={props.connectionsLoaded}
              onAuth={props.onAuth}
              onLeave={props.onLeave}
            />
          ))}
        </>
      )}
    </section>
  );
}
