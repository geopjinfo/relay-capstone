declare const sql: { raw(text: string): unknown };
export const q = sql['raw']('select 1');
