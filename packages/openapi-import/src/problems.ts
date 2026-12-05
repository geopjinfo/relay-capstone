/** Why a whole spec is refused. */
export type ImportRefusalCode =
  | 'too_large'
  | 'too_deep'
  | 'invalid_document'
  | 'unsupported_version'
  | 'remote_ref'
  | 'too_many_operations'
  | 'no_operations'
  | 'enum_too_large'
  | 'schema_too_deep'
  | 'too_many_schemas'
  | 'output_too_large';

/** Why one operation is left out while the rest import. */
export type SkipReason =
  | 'unsupported_ref'
  | 'missing_ref'
  | 'invalid_schema'
  | 'unsupported_body'
  | 'invalid_operation'
  | 'schema_too_complex';

export class ImportRefusal extends Error {
  constructor(
    readonly code: ImportRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = 'ImportRefusal';
  }
}

export class SchemaProblem extends Error {
  constructor(
    readonly code: SkipReason,
    message: string,
  ) {
    super(message);
    this.name = 'SchemaProblem';
  }
}
