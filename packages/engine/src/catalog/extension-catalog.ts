// The extension catalog (REQ-207): node and trigger specs beyond pack/data/node_catalog.json, in
// the same file shape, loaded only when RELAY_EXT_CATALOG is on. It lives in code, not under pack/,
// so the pack stays byte-identical and the images need no new path. A new entry lands with its
// executor and its name in EXTENSION_TYPES (catalog.ts); the loader refuses either one alone.
export const EXTENSION_CATALOG_FILE: {
  readonly triggers: readonly unknown[];
  readonly nodes: readonly unknown[];
} = Object.freeze({
  triggers: Object.freeze([]),
  nodes: Object.freeze([
    Object.freeze({
      type: 'code',
      description:
        'Runs JavaScript or TypeScript in a sandbox with no network, filesystem or timers. The code is the body of function (input) and returns a JSON value that must match output_schema (REQ-497).',
      side_effect: false,
      requires_approval: false,
      params: {
        language: { type: 'string', required: true, enum: ['javascript', 'typescript'] },
        // Never templated: a template here would splice run data into the program itself.
        source: { type: 'string', required: true },
        input: {
          type: 'object',
          required: true,
          templatable: true,
          description: 'The values the code is given, by template path lookup',
        },
        output_schema: {
          type: 'object',
          required: true,
          description: 'JSON Schema the returned value must conform to',
        },
        clock: {
          type: 'string',
          required: false,
          enum: ['none', 'seeded'],
          description: 'seeded gives the code a fixed clock and a repeatable Math.random',
        },
      },
      output: 'defined by output_schema',
    }),
    Object.freeze({
      type: 'match_input',
      description:
        'Routes a run on the shape of its input (REQ-623). The first case whose JSON Schema the value matches names the route; later nodes compare {{nodes.<id>.output.route}}. Deterministic, no side effect.',
      side_effect: false,
      requires_approval: false,
      params: {
        value: { type: 'string', required: true, templatable: true },
        routing: { type: 'object', required: true },
      },
      output: { route: 'string', matched: 'boolean', case_index: 'number|null' },
      notes:
        'value is usually "{{trigger.body}}" and must render to a JSON object, or no case matches. routing is {"cases": [{"route": "order", "schema": {...}}], "default": "other"}: 1 to 20 cases, each schema under the usage.input_schema rules (object root, no regex, no references, at most 8 KiB). With no match and no default the step fails with no_route_matched.',
    }),
    Object.freeze({
      type: 'wait_event',
      description:
        'Pauses the run until an event with this name and key is delivered, or the timeout passes. The run stays running and holds no worker while it waits (REQ-284).',
      side_effect: false,
      requires_approval: false,
      params: {
        event: {
          type: 'string',
          required: true,
          description: 'The event name to wait for, such as customer.reply',
        },
        key: {
          type: 'string',
          required: true,
          templatable: true,
          description: 'Only an event sent with this key resumes the run, such as the order id',
        },
        timeout_seconds: {
          type: 'number',
          required: true,
          description: 'How long to wait, from 1 second to 30 days',
        },
        on_timeout: {
          type: 'string',
          required: false,
          enum: ['fail', 'continue'],
          description: 'fail (the default) ends the run failed; continue outputs received: false',
        },
      },
      output: '{ received, event, key, payload, received_at }',
    }),
    Object.freeze({
      type: 'send_email',
      description:
        "Sends one email through the worker's transport (REQ-626), chosen by RELAY_EMAIL_TRANSPORT: resend (Resend's https api) or smtp (REQ-627). The sender is the worker's RELAY_EMAIL_FROM. Side effect: the step key is the provider's idempotency key.",
      side_effect: true,
      requires_approval: false,
      params: Object.freeze({
        to: Object.freeze({
          type: 'string',
          required: true,
          templatable: true,
          description: 'one email address',
        }),
        subject: Object.freeze({ type: 'string', required: true, templatable: true }),
        text: Object.freeze({
          type: 'string',
          required: true,
          templatable: true,
          description: 'plain-text body',
        }),
        html: Object.freeze({
          type: 'string',
          required: false,
          templatable: true,
          description: 'HTML body sent beside text; values from templates are HTML-escaped',
        }),
        attachments: Object.freeze({
          type: 'object',
          required: false,
          templatable: true,
          description:
            'up to 10 files, each a file name and the http or https URL the worker fetches it from',
        }),
        reply_to: Object.freeze({ type: 'string', required: false, templatable: true }),
        credential: Object.freeze({
          type: 'object',
          required: false,
          description: 'the provider api key or SMTP password, as {"$secret": "NAME"}',
        }),
      }),
      output: Object.freeze({ delivered: 'boolean', message_id: 'string', transport: 'string' }),
      notes:
        'to is a single plain address; a list, a display name or a line break fails the step with invalid_email. Line breaks in subject become spaces. A worker with RELAY_EMAIL_ALLOWED_DOMAINS refuses other recipient domains with recipient_not_allowed, and one with no transport fails with email_unavailable. Resend dedupes on the step key for 24 hours. SMTP has no such key: the step key becomes the Message-ID, and a crash after the server accepted the message sends it again with the same Message-ID. Attachments are fetched before the send, at most 10 MiB in all, or the step fails with invalid_attachment; the output then adds attachments: [{filename, bytes}]. Templates in html are escaped for element text and quoted attributes only (REQ-463).',
    }),
    Object.freeze({
      type: 'agent',
      description:
        'A bounded agent loop (REQ-286): the model either calls one of the listed tools or finishes with a result that matches output_schema. Every model turn and every tool call is its own step, with its own step_seq. Needs RELAY_AGENT_NODE.',
      side_effect: false,
      requires_approval: false,
      params: Object.freeze({
        prompt: Object.freeze({ type: 'string', required: true, templatable: true }),
        output_schema: Object.freeze({
          type: 'object',
          required: true,
          description: 'JSON Schema the finished result must conform to',
        }),
        tools: Object.freeze({
          type: 'object',
          required: true,
          description:
            'tool name to {description, input_schema, request: {method, url, headers?}, approval?}',
        }),
        max_turns: Object.freeze({
          type: 'number',
          required: false,
          description: 'model turns allowed, 1 to 20, default 5; the last turn must finish',
        }),
      }),
      output: Object.freeze({
        status: 'string',
        turn: 'number',
        result: 'defined by output_schema',
      }),
      notes:
        'A tool is a fixed HTTP request: the url and headers are literal, and the model fills only the arguments, checked against input_schema, sent as the query on GET and as the JSON body otherwise. A tool that is not a GET waits for an approval on every call unless its approval is none. Tool results go back to the model as data, cut at 8,000 characters. Later steps read {{nodes.<id>.output.result}}.',
    }),
    Object.freeze({
      type: 'call_operation',
      description:
        "Calls one operation of an imported OpenAPI integration, pinned by version (REQ-494). The params are checked against the operation's schema before the call and a 2xx body after it. A read (GET, HEAD, OPTIONS) sends no step key; any other method is a side effect and sends the step key as Idempotency-Key.",
      side_effect: true,
      requires_approval: false,
      params: Object.freeze({
        integration: Object.freeze({ type: 'string', required: true }),
        version: Object.freeze({
          type: 'number',
          required: true,
          description: 'the imported version, so a later import never changes the step',
        }),
        operation: Object.freeze({ type: 'string', required: true }),
        method: Object.freeze({
          type: 'string',
          required: true,
          enum: ['GET', 'PUT', 'POST', 'DELETE', 'OPTIONS', 'HEAD', 'PATCH'],
          description: "the operation's method, which decides whether the step is a side effect",
        }),
        path: Object.freeze({ type: 'object', required: false, templatable: true }),
        query: Object.freeze({ type: 'object', required: false, templatable: true }),
        header: Object.freeze({ type: 'object', required: false, templatable: true }),
        body: Object.freeze({ type: 'object', required: false, templatable: true }),
        auth: Object.freeze({
          type: 'object',
          required: false,
          description:
            'credential headers, each a connection reference {"$connection": "NAME"}; needs RELAY_CONNECTIONS',
        }),
      }),
      output: Object.freeze({ status: 'number', body: 'object|array|string|number|boolean|null' }),
      notes:
        "path, query, header and body together must pass the operation's params check, or the step fails with invalid_params and nothing is sent. A 2xx body that fails the output check fails the step with output_mismatch after the call. The first server in the spec that is an absolute http or https URL is called. A missing operation, or one whose method differs from the step's, fails with operation_unavailable. auth headers are filled from connections just before the call, only when the connection allows the operation server's origin, and are not part of the params check.",
    }),
    Object.freeze({
      type: 'slack_message',
      description:
        'Posts a message to a Slack channel with chat.postMessage, as the bot whose token a bearer connection holds (REQ-487). A side effect: Slack does not dedupe, so a send cut off by a crash can post twice.',
      side_effect: true,
      requires_approval: false,
      params: Object.freeze({
        auth: Object.freeze({
          type: 'object',
          required: true,
          description:
            'exactly {"authorization": {"$connection": "NAME"}}: a bearer connection holding the bot token, which allows https://slack.com; needs RELAY_CONNECTIONS',
        }),
        channel: Object.freeze({
          type: 'string',
          required: true,
          templatable: true,
          description: 'a channel id such as C024BE91L, or #name for a public channel',
        }),
        text: Object.freeze({
          type: 'string',
          required: true,
          templatable: true,
          description: 'the message, at most 40,000 characters, in Slack mrkdwn',
        }),
        thread_ts: Object.freeze({
          type: 'string',
          required: false,
          templatable: true,
          description: "a message's ts, to reply in its thread",
        }),
      }),
      output: Object.freeze({ channel: 'string', ts: 'string', thread_ts: 'string?' }),
      notes:
        "Slack answers ok:false with a reason: a credential problem fails the step as connection_unusable, a Slack outage is retried, anything else fails it. Later steps read {{nodes.<id>.output.ts}}, for example as another step's thread_ts.",
    }),
    Object.freeze({
      type: 'sheets_append_row',
      description:
        'Appends one row to a Google Sheets tab with values.append, with the token an OAuth2 or bearer connection holds (REQ-487). A side effect: Sheets does not dedupe, so a send cut off by a crash can append the row twice.',
      side_effect: true,
      requires_approval: false,
      params: Object.freeze({
        auth: Object.freeze({
          type: 'object',
          required: true,
          description:
            'exactly {"authorization": {"$connection": "NAME"}}: an OAuth2 (scope spreadsheets) or bearer connection that allows https://sheets.googleapis.com; needs RELAY_CONNECTIONS',
        }),
        spreadsheet_id: Object.freeze({
          type: 'string',
          required: true,
          templatable: true,
          description: "the id in the spreadsheet's URL, between /d/ and /edit",
        }),
        sheet: Object.freeze({
          type: 'string',
          required: true,
          templatable: true,
          description: 'the tab to append to, by its title, such as Sheet1',
        }),
        columns: Object.freeze({
          type: 'object',
          required: true,
          templatable: true,
          description:
            'the row, keyed by column letter (A to ZZ, at most 200): {"A": "{{trigger.body.email}}", "C": 42}. Values are written as typed, never as formulas',
        }),
      }),
      output: Object.freeze({
        spreadsheet_id: 'string',
        updated_range: 'string',
        updated_rows: 'number',
      }),
      notes:
        'Sheets appends after the last row of the table on the tab. Columns left out stay empty. A refused token is refreshed once for an OAuth2 connection; a 403 means the connection has no access to the spreadsheet.',
    }),
    Object.freeze({
      type: 'airtable_create_record',
      description:
        'Creates one record in an Airtable table, with the personal access token a bearer connection holds (REQ-473). A side effect: Airtable does not dedupe, so a send cut off by a crash can create the record twice.',
      side_effect: true,
      requires_approval: false,
      params: Object.freeze({
        auth: Object.freeze({
          type: 'object',
          required: true,
          description:
            'exactly {"authorization": {"$connection": "NAME"}}: a bearer connection holding a personal access token with data.records:write, which allows https://api.airtable.com; needs RELAY_CONNECTIONS',
        }),
        base_id: Object.freeze({
          type: 'string',
          required: true,
          templatable: true,
          description: "the base's id, app followed by 14 letters or digits",
        }),
        table: Object.freeze({
          type: 'string',
          required: true,
          templatable: true,
          description: "the table's id (tbl…) or name; an id keeps working after a rename",
        }),
        fields: Object.freeze({
          type: 'object',
          required: true,
          templatable: true,
          description:
            'the record, keyed by field name or id: {"Email": "{{trigger.body.email}}", "Score": 42}. Values must fit their field types as they are',
        }),
      }),
      output: Object.freeze({ record_id: 'string', created_time: 'string' }),
      notes:
        'Airtable checks each value against its field: a value that does not fit fails the step (422) rather than being converted. A 429 is retried after the backoff; Airtable allows 5 requests a second per base.',
    }),
    Object.freeze({
      type: 'notion_create_page',
      description:
        'Creates one page in a Notion data source (a database), with the token a bearer or OAuth2 connection holds (REQ-473). A side effect: Notion does not dedupe, so a send cut off by a crash can create the page twice.',
      side_effect: true,
      requires_approval: false,
      params: Object.freeze({
        auth: Object.freeze({
          type: 'object',
          required: true,
          description:
            'exactly {"authorization": {"$connection": "NAME"}}: a bearer connection holding an internal integration token, or an OAuth2 connection, which allows https://api.notion.com; needs RELAY_CONNECTIONS',
        }),
        data_source_id: Object.freeze({
          type: 'string',
          required: true,
          templatable: true,
          description:
            "the data source's id, from the database's Manage data sources menu; share the database with the integration first",
        }),
        properties: Object.freeze({
          type: 'object',
          required: true,
          templatable: true,
          description:
            'the page, keyed by property name, each one type and a plain value: {"Name": {"title": "{{trigger.body.subject}}"}, "Score": {"number": 3}, "Tags": {"multi_select": ["new"]}}. Types: title, rich_text, number, checkbox, select, status, multi_select, date, url, email, phone_number',
        }),
      }),
      output: Object.freeze({ page_id: 'string', url: 'string' }),
      notes:
        'Text over 2,000 characters is split into several text items, up to 200,000. An empty value clears a select, date, url, email or phone number. Requests pin Notion-Version 2026-03-11.',
    }),
    Object.freeze({
      type: 'airtable_find_records',
      description:
        'Finds the records in an Airtable table whose fields equal the given values (REQ-473). A read: it changes nothing and is retried like any read.',
      side_effect: false,
      requires_approval: false,
      params: Object.freeze({
        auth: Object.freeze({
          type: 'object',
          required: true,
          description:
            'exactly {"authorization": {"$connection": "NAME"}}: a bearer connection holding a personal access token with data.records:read, which allows https://api.airtable.com; needs RELAY_CONNECTIONS',
        }),
        base_id: Object.freeze({
          type: 'string',
          required: true,
          templatable: true,
          description: "the base's id, app followed by 14 letters or digits",
        }),
        table: Object.freeze({
          type: 'string',
          required: true,
          templatable: true,
          description: "the table's id (tbl…) or name; an id keeps working after a rename",
        }),
        match: Object.freeze({
          type: 'object',
          required: true,
          templatable: true,
          description:
            'the fields to match, 1 to 10, each equal to text, a number or true/false: {"Email": "{{trigger.body.email}}"}. Names may not hold braces',
        }),
        limit: Object.freeze({
          type: 'number',
          required: false,
          description: 'at most this many records, 1 to 100; 10 when left out',
        }),
      }),
      output: Object.freeze({ records: 'array', count: 'number', truncated: 'boolean' }),
      notes:
        'Each record is {id, created_time, fields}. A match is exact: text compares case and all, and an empty field equals "" or false. Later steps read {{nodes.<id>.output.records.0.id}} and branch on {{nodes.<id>.output.count}}; when truncated is true more than 100 records matched the formula, so a count of 0 is not proof of none.',
    }),
    Object.freeze({
      type: 'airtable_update_record',
      description:
        'Sets fields on one Airtable record (REQ-473). A side effect, but setting the same values again leaves the same record, so a timeout is retried.',
      side_effect: true,
      requires_approval: false,
      params: Object.freeze({
        auth: Object.freeze({
          type: 'object',
          required: true,
          description:
            'exactly {"authorization": {"$connection": "NAME"}}: a bearer connection holding a personal access token with data.records:write, which allows https://api.airtable.com; needs RELAY_CONNECTIONS',
        }),
        base_id: Object.freeze({
          type: 'string',
          required: true,
          templatable: true,
          description: "the base's id, app followed by 14 letters or digits",
        }),
        table: Object.freeze({
          type: 'string',
          required: true,
          templatable: true,
          description: "the table's id (tbl…) or name; an id keeps working after a rename",
        }),
        record_id: Object.freeze({
          type: 'string',
          required: true,
          templatable: true,
          description:
            'the record to change, rec followed by 14 letters or digits, often {{nodes.<find>.output.records.0.id}}',
        }),
        fields: Object.freeze({
          type: 'object',
          required: true,
          templatable: true,
          description:
            'the fields to set, keyed by name or id; fields left out keep their values. Values must fit their field types as they are',
        }),
      }),
      output: Object.freeze({ record_id: 'string' }),
      notes: 'Typecast is off: a value that does not fit its field fails the step (422).',
    }),
    Object.freeze({
      type: 'notion_query_pages',
      description:
        'Finds the pages in a Notion data source whose properties equal the given values (REQ-473). A read: it changes nothing and is retried like any read.',
      side_effect: false,
      requires_approval: false,
      params: Object.freeze({
        auth: Object.freeze({
          type: 'object',
          required: true,
          description:
            'exactly {"authorization": {"$connection": "NAME"}}: a bearer connection holding an internal integration token, or an OAuth2 connection, which allows https://api.notion.com; needs RELAY_CONNECTIONS',
        }),
        data_source_id: Object.freeze({
          type: 'string',
          required: true,
          templatable: true,
          description:
            "the data source's id, from the database's Manage data sources menu; share the database with the integration first",
        }),
        match: Object.freeze({
          type: 'object',
          required: true,
          templatable: true,
          description:
            'the properties to match, 1 to 10, each one type and a plain value: {"Email": {"email": "{{trigger.body.email}}"}, "Done": {"checkbox": false}}. Types: title, rich_text, number, checkbox, select, status, url, email, phone_number',
        }),
        limit: Object.freeze({
          type: 'number',
          required: false,
          description: 'at most this many pages, 1 to 100; 10 when left out',
        }),
      }),
      output: Object.freeze({ pages: 'array', count: 'number', truncated: 'boolean' }),
      notes:
        'Each page is {id, url, created_time, properties}, with properties as plain values (text, numbers, true/false, option names, a date\'s start); people, relations, files and formulas are left out. A match is exact: text compares case and all, and "" matches an empty property. Later steps read {{nodes.<id>.output.pages.0.id}}; when truncated is true more than 100 pages matched the filter, so a count of 0 is not proof of none. Requests pin Notion-Version 2026-03-11.',
    }),
    Object.freeze({
      type: 'notion_update_page',
      description:
        'Sets properties on one Notion page (REQ-473). A side effect, but setting the same values again leaves the same page, so a timeout is retried.',
      side_effect: true,
      requires_approval: false,
      params: Object.freeze({
        auth: Object.freeze({
          type: 'object',
          required: true,
          description:
            'exactly {"authorization": {"$connection": "NAME"}}: a bearer connection holding an internal integration token, or an OAuth2 connection, which allows https://api.notion.com; needs RELAY_CONNECTIONS',
        }),
        page_id: Object.freeze({
          type: 'string',
          required: true,
          templatable: true,
          description: 'the page to change, often {{nodes.<query>.output.pages.0.id}}',
        }),
        properties: Object.freeze({
          type: 'object',
          required: true,
          templatable: true,
          description:
            'the properties to set, in the same shorthand as notion_create_page: {"Stage": {"status": "Done"}}; properties left out keep their values',
        }),
      }),
      output: Object.freeze({ page_id: 'string', url: 'string' }),
      notes:
        'An empty value clears a select, date, url, email or phone number. A page in the trash fails the step (400). Requests pin Notion-Version 2026-03-11.',
    }),
    Object.freeze({
      type: 'call_workflow',
      description:
        'Starts another published workflow of the workspace as a child run, waits for it to end and outputs its result (REQ-285). The run stays running and holds no worker while it waits. Needs RELAY_SUBWORKFLOWS.',
      side_effect: false,
      requires_approval: false,
      params: Object.freeze({
        workflow_id: Object.freeze({
          type: 'string',
          required: true,
          description: "the workflow to start; never templated, so a run can't pick its own target",
        }),
        input: Object.freeze({
          type: 'object',
          required: false,
          templatable: true,
          description: "the child's trigger body, {} when left out",
        }),
        timeout_seconds: Object.freeze({
          type: 'number',
          required: true,
          description: 'how long to wait for the child, from 1 second to 30 days',
        }),
        on_failure: Object.freeze({
          type: 'string',
          required: false,
          enum: ['fail', 'continue'],
          description:
            "fail (the default) fails the step when the child fails, is cancelled or can't start; continue outputs its status instead",
        }),
      }),
      output: '{ run_id, status, output, error }',
      notes:
        "The child starts from the workflow's serving version with its own step cap and limits, at most 3 calls deep. output is the child's last succeeded step output when it succeeded, else null. A timeout fails the step with child_run_timed_out and cancels the child; so does any other end of the parent while the child runs.",
    }),
    Object.freeze({
      type: 'sheets_find_rows',
      description:
        'Finds the rows of a Google Sheets tab whose cells equal the given values (REQ-473). A read: it changes nothing and is retried like any read.',
      side_effect: false,
      requires_approval: false,
      params: Object.freeze({
        auth: Object.freeze({
          type: 'object',
          required: true,
          description:
            'exactly {"authorization": {"$connection": "NAME"}}: an OAuth2 (scope spreadsheets) or bearer connection that allows https://sheets.googleapis.com; needs RELAY_CONNECTIONS',
        }),
        spreadsheet_id: Object.freeze({
          type: 'string',
          required: true,
          templatable: true,
          description: "the id in the spreadsheet's URL, between /d/ and /edit",
        }),
        sheet: Object.freeze({
          type: 'string',
          required: true,
          templatable: true,
          description: 'the tab, by its title, such as Sheet1',
        }),
        match: Object.freeze({
          type: 'object',
          required: true,
          templatable: true,
          description:
            'the cells to match, keyed by column letter, 1 to 10, each equal to text, a number or true/false: {"B": "{{trigger.body.email}}"}. "" matches an empty cell',
        }),
        first_row: Object.freeze({
          type: 'number',
          required: false,
          description: 'the first row to read, such as 2 to skip a header; 1 when left out',
        }),
        last_column: Object.freeze({
          type: 'string',
          required: false,
          description:
            'the last column to read, A to ZZ; Z when left out. Match columns must sit at or before it',
        }),
        limit: Object.freeze({
          type: 'number',
          required: false,
          description: 'at most this many rows, 1 to 100; 10 when left out',
        }),
      }),
      output: Object.freeze({ rows: 'array', count: 'number', truncated: 'boolean' }),
      notes:
        "Each row is {row, values}, with row its number on the tab and values keyed by column letter. Sheets cannot filter by value, so the step reads 1,000 rows from first_row as unformatted values (numbers as numbers, dates as shown) and compares each cell exactly: text compares case and all, and a number never equals its text. It reads the tab's grid size first (one small request), so truncated is true when more rows matched than limit or the tab goes on past the block; a tab with many blank rows past its data can report truncated with nothing left to find. A first_row past the grid lists nothing, a missing tab fails the step, and a tab too wide for the answer cap fails it too; set last_column lower.",
    }),
    Object.freeze({
      type: 'sheets_update_row',
      description:
        'Sets cells in one row of a Google Sheets tab (REQ-473). A side effect, but writing the same values again leaves the same row, so a timeout is retried.',
      side_effect: true,
      requires_approval: false,
      params: Object.freeze({
        auth: Object.freeze({
          type: 'object',
          required: true,
          description:
            'exactly {"authorization": {"$connection": "NAME"}}: an OAuth2 (scope spreadsheets) or bearer connection that allows https://sheets.googleapis.com; needs RELAY_CONNECTIONS',
        }),
        spreadsheet_id: Object.freeze({
          type: 'string',
          required: true,
          templatable: true,
          description: "the id in the spreadsheet's URL, between /d/ and /edit",
        }),
        sheet: Object.freeze({
          type: 'string',
          required: true,
          templatable: true,
          description: 'the tab, by its title, such as Sheet1',
        }),
        row: Object.freeze({
          type: 'string',
          required: true,
          templatable: true,
          description: 'the row number, such as "7", often {{nodes.<find>.output.rows.0.row}}',
        }),
        columns: Object.freeze({
          type: 'object',
          required: true,
          templatable: true,
          description:
            'the cells to set, keyed by column letter (A to ZZ, at most 200): {"D": "done"}. Columns left out keep their values; null or "" clears a cell. Values are written as typed, never as formulas',
        }),
      }),
      output: Object.freeze({ spreadsheet_id: 'string', row: 'number', updated_cells: 'number' }),
      notes:
        'Each named cell is its own range, so the cells between stay as they are. updated_cells counts the cells written; writing the same values again counts them again. A row or column past the tab\'s grid fails the step (400) rather than growing the tab. A literal row is text, such as "7".',
    }),
    Object.freeze({
      type: 'retrieve',
      description:
        'Finds the passages of a workspace knowledge base nearest in meaning to a query, for the next AI step to read (REQ-475). A read: it changes nothing and is retried like any read.',
      side_effect: false,
      requires_approval: false,
      params: Object.freeze({
        knowledge_base: Object.freeze({
          type: 'string',
          required: true,
          description: 'the base to search, by name; it must exist in the workspace at publish',
        }),
        query: Object.freeze({
          type: 'string',
          required: true,
          templatable: true,
          description:
            'what to look for, often {{trigger.body.question}}; at most 8,000 characters',
        }),
        top_k: Object.freeze({
          type: 'number',
          required: false,
          description: 'how many passages, 1 to 20; 5 when left out',
        }),
      }),
      output: Object.freeze({ passages: 'array', count: 'number' }),
      notes:
        'Each passage is {text, score, document_id, chunk, title, source}, nearest first; score is cosine similarity, 1 for the same direction. A base with no documents gives count 0. Passages are uploaded text: an AI step that reads them treats them as untrusted input, like any run data. The worker embeds the query with its EMBEDDINGS_MODEL, which must be the model the base was filled with, or the step fails with knowledge_base_unavailable.',
    }),
  ]),
});
