import {
  Kysely,
  PostgresDialect,
  type AbortableOperationOptions,
  type CompiledQuery,
  type DatabaseConnection,
  type Dialect,
  type Driver,
  type KyselyConfig,
} from 'kysely';
import type pg from 'pg';
import type { Database } from '../schema/tables.js';

/**
 * What a query observer learns about a statement: the operation and the first table it names.
 * Never the SQL text or a parameter: both can carry payload values (SAD 7 data governance).
 */
export interface QueryDescription {
  /** SELECT, INSERT, UPDATE, DELETE, BEGIN, COMMIT, ROLLBACK, SAVEPOINT, ... */
  readonly operation: string;
  /** The table after FROM, INTO or UPDATE, without its schema; null when there is none. */
  readonly table: string | null;
}

/**
 * Wraps each statement's execution. The apps pass one that opens a database client span
 * (REQ-274, D-331), so this package stays free of OTel. It must call `run` once and return or
 * rethrow what it gives.
 */
export type QueryObserver = <T>(query: QueryDescription, run: () => Promise<T>) => Promise<T>;

export interface CreateDbOptions {
  readonly observe?: QueryObserver;
  /** Kysely's query log; nothing in the apps sets it yet, and it must work beside `observe`. */
  readonly log?: KyselyConfig['log'];
}

const KIND_OPERATION: Readonly<Record<string, string>> = {
  SelectQueryNode: 'SELECT',
  InsertQueryNode: 'INSERT',
  UpdateQueryNode: 'UPDATE',
  DeleteQueryNode: 'DELETE',
  MergeQueryNode: 'MERGE',
};
const IDENT = String.raw`"?([A-Za-z_][\w$]*)"?`;
const TARGET = new RegExp(String.raw`\b(?:from|into|update)\s+${IDENT}(?:\.${IDENT})?`, 'i');

/** Exported for the unit test; reads identifiers only, which are never bound parameters. */
export function describeQuery(compiled: CompiledQuery): QueryDescription {
  const byKind = KIND_OPERATION[compiled.query.kind];
  const firstWord = /^\s*([A-Za-z]+)/.exec(compiled.sql)?.[1]?.toUpperCase() ?? 'QUERY';
  const target = TARGET.exec(compiled.sql);
  return {
    operation: byKind ?? (firstWord === 'START' ? 'BEGIN' : firstWord),
    table: target === null ? null : (target[2] ?? target[1] ?? null),
  };
}

/** A property of the real object, its methods called with the real object as `this`. */
function forward(target: object, prop: string | symbol): unknown {
  const value: unknown = Reflect.get(target, prop, target);
  if (typeof value !== 'function') return value;
  return (...args: unknown[]): unknown => Reflect.apply(value, target, args);
}

/**
 * A view of the driver's connection whose statements go through the observer. Everything else,
 * the driver's private release and discard methods included, reaches the real connection.
 * The observer calls the real connection's `executeQuery`, and an assignment to it (Kysely's `log` option
 * wraps it that way) stays on the view: read back through the view, the observer would
 * otherwise call the wrapper that calls the observer, forever. `streamQuery` isn't observed;
 * nothing streams today.
 */
function observedConnection(conn: DatabaseConnection, observe: QueryObserver): DatabaseConnection {
  // Read from the real connection, never through the view, and the set trap below keeps any
  // reassignment off the real connection, so this always reaches the driver's own method.
  const observed = <R>(compiled: CompiledQuery, options?: AbortableOperationOptions) =>
    observe(describeQuery(compiled), () => conn.executeQuery<R>(compiled, options));
  let assigned: unknown = undefined;
  return new Proxy(conn, {
    get(target, prop) {
      if (prop === 'executeQuery') return assigned ?? observed;
      return forward(target, prop);
    },
    set(target, prop, value: unknown) {
      if (prop === 'executeQuery') {
        assigned = value;
        return true;
      }
      return Reflect.set(target, prop, value, target);
    },
  });
}

function observedDialect(inner: Dialect, observe: QueryObserver): Dialect {
  return {
    createAdapter: () => inner.createAdapter(),
    createQueryCompiler: () => inner.createQueryCompiler(),
    createIntrospector: (db) => inner.createIntrospector(db),
    createDriver: () => {
      const driver = inner.createDriver();
      // One view per connection, so the driver's own WeakMaps keep working on the real one.
      const views = new WeakMap<DatabaseConnection, DatabaseConnection>();
      return new Proxy(driver, {
        get(target, prop) {
          if (prop === 'acquireConnection') {
            return async (...args: Parameters<Driver['acquireConnection']>) => {
              const conn = await target.acquireConnection(...args);
              let view = views.get(conn);
              if (view === undefined) {
                view = observedConnection(conn, observe);
                views.set(conn, view);
              }
              return view;
            };
          }
          return forward(target, prop);
        },
      });
    },
  };
}

export function createDb(pool: pg.Pool, options: CreateDbOptions = {}): Kysely<Database> {
  const dialect = new PostgresDialect({ pool });
  return new Kysely<Database>({
    dialect: options.observe === undefined ? dialect : observedDialect(dialect, options.observe),
    ...(options.log === undefined ? {} : { log: options.log }),
  });
}
