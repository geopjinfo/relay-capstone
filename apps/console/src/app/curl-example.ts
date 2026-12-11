/** A string in single quotes for a POSIX shell. */
function shellQuote(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

/**
 * A curl command that starts the workflow. A webhook posts the input as the whole body with the
 * secret header; a manual trigger wraps it in `input` and needs an API key. A secret that isn't
 * on screen is an environment variable, so the command never carries a placeholder as a value.
 */
export function curlExample(options: {
  origin: string;
  workflowId: string;
  kind: 'webhook' | 'manual';
  input: Readonly<Record<string, unknown>>;
  secret: string | null;
}): string {
  const id = encodeURIComponent(options.workflowId);
  const json = 'content-type: application/json';
  if (options.kind === 'webhook') {
    const secret = options.secret ?? '$RELAY_SECRET';
    return [
      `curl -X POST ${shellQuote(`${options.origin}/hooks/${id}`)} \\`,
      `  -H ${shellQuote(json)} \\`,
      // The variable form needs double quotes so the shell expands it.
      `  -H ${options.secret === null ? `"X-Relay-Secret: ${secret}"` : shellQuote(`X-Relay-Secret: ${secret}`)} \\`,
      `  -d ${shellQuote(JSON.stringify(options.input))}`,
    ].join('\n');
  }
  return [
    `curl -X POST ${shellQuote(`${options.origin}/workflows/${id}/trigger`)} \\`,
    `  -H ${shellQuote(json)} \\`,
    '  -H "Authorization: Bearer $RELAY_API_KEY" \\',
    `  -d ${shellQuote(JSON.stringify({ input: options.input }))}`,
  ].join('\n');
}
