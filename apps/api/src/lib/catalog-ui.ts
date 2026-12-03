import { CatalogUi } from '@relay/contract';

/**
 * Plain names, icons and field labels for the builder (REQ-311, ADR-0004). Keyed by catalog type
 * and param name; the catalog-ui test fails when a key names something the catalog doesn't list.
 * Icon names are Lucide's; the console picks the component.
 */
export const CATALOG_UI: CatalogUi = CatalogUi.parse({
  nodes: {
    http_request: {
      name: 'Call an API',
      description: 'Send an HTTP request to another service and use its answer.',
      icon: 'globe',
      category: 'app',
      fields: {
        method: {
          label: 'Method',
          widget: 'select',
          option_labels: {
            GET: 'GET (read)',
            POST: 'POST (create)',
            PUT: 'PUT (replace)',
            DELETE: 'DELETE (remove)',
          },
        },
        url: {
          label: 'URL',
          placeholder: 'https://api.example.com/orders',
          help: 'Keep the https:// address fixed and insert data only in the path or query.',
        },
        headers: {
          label: 'Headers',
          widget: 'json',
          help: 'Header names and values. Use a secret reference for keys, never the key itself.',
        },
        body: { label: 'Body', widget: 'json' },
      },
    },
    condition: {
      name: 'Check a condition',
      description: 'Compare two values and go one way if it holds, the other way if not.',
      icon: 'split',
      category: 'condition',
      fields: {
        left: { label: 'Value', help: 'Usually data from the trigger or an earlier step.' },
        op: {
          label: 'Comparison',
          widget: 'select',
          option_labels: {
            equals: 'is',
            not_equals: 'is not',
            greater_than: 'is more than',
            less_than: 'is less than',
            contains: 'contains',
          },
        },
        right: { label: 'Compare with' },
      },
    },
    delay: {
      name: 'Wait',
      description: 'Pause the run for a while before the next step.',
      icon: 'timer',
      category: 'wait',
      fields: { seconds: { label: 'Wait for', widget: 'duration', help: 'Up to 30 days.' } },
    },
    notify: {
      name: 'Send a message',
      description: 'Send an email or a chat message.',
      icon: 'mail',
      category: 'app',
      fields: {
        channel: {
          label: 'Send by',
          widget: 'select',
          option_labels: { email: 'Email', chat: 'Chat' },
        },
        to: {
          label: 'To',
          placeholder: '#support',
          help: 'An email address, or a chat channel like #support.',
        },
        subject: { label: 'Subject', help: 'Email only.' },
        message: { label: 'Message', widget: 'textarea' },
      },
    },
    ai: {
      name: 'Ask AI',
      description: 'Have the AI read data and answer with the fields you list.',
      icon: 'sparkles',
      category: 'ai',
      fields: {
        prompt: {
          label: 'Instructions',
          widget: 'textarea',
          help: 'What the AI should do. Data you insert is treated as untrusted input.',
        },
        output_schema: {
          label: 'Answers',
          widget: 'schema',
          help: 'The fields the AI must answer with. Give choices where you can, so branches stay predictable.',
        },
      },
    },
    approval: {
      name: 'Ask for approval',
      description: 'Pause until a person approves or rejects. A rejection stops the run.',
      icon: 'hand',
      category: 'approval',
      fields: {
        message: {
          label: 'Message to the approver',
          widget: 'textarea',
          help: 'Include what the approver needs to decide, such as the order and the amount.',
        },
      },
    },
    order_action: {
      name: 'Act on an order',
      description: 'Refund an order or send a replacement. Needs an approval before it.',
      icon: 'package',
      category: 'app',
      fields: {
        action: {
          label: 'Action',
          widget: 'select',
          option_labels: { refund: 'Refund', replacement: 'Send a replacement' },
        },
        order_id: { label: 'Order', placeholder: 'ord_1001' },
        amount_usd: {
          label: 'Refund amount (USD)',
          widget: 'currency',
          help: 'Refunds only. Leave it empty to refund the whole order.',
        },
      },
    },
  },
  triggers: {
    webhook: {
      name: 'When a webhook arrives',
      description: "Another system starts a run by posting JSON to this workflow's address.",
      icon: 'webhook',
      category: 'trigger',
      fields: {
        secret: {
          label: 'Secret',
          widget: 'secret',
          help: 'Callers send it in the X-Relay-Secret header.',
        },
      },
    },
    schedule: {
      name: 'On a schedule',
      description: 'Start a run at set times.',
      icon: 'calendar-clock',
      category: 'trigger',
      fields: { cron: { label: 'Schedule', widget: 'cron', placeholder: '*/5 * * * *' } },
    },
    manual: {
      name: 'When started by hand',
      description: 'Start a run from the console or the API with the input you give it.',
      icon: 'play',
      category: 'trigger',
      fields: {},
    },
  },
});
