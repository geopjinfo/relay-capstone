import { startGateway } from './gateway.js';

// `node --conditions=@relay/source --import tsx examples/chat-gateway/run.ts`: the chat gateway
// on GATEWAY_PORT (default 8090), forwarding to Relay. See README.md for the env it reads.

function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === '') {
    process.stderr.write(`chat-gateway needs ${name} (see examples/chat-gateway/README.md)\n`);
    process.exit(2);
  }
  return v;
}

const signingSecret = process.env['RELAY_CHAT_SIGNING_SECRET'];
const port = Number(env('GATEWAY_PORT', '8090'));
const gateway = await startGateway(
  {
    relayUrl: env('RELAY_URL', 'http://localhost:8080').replace(/\/$/, ''),
    token: env('RELAY_DEMO_TOKEN'),
    workflowId: env('RELAY_CHAT_WORKFLOW', 'wf_chat_intake'),
    hookSecret: env('RELAY_CHAT_HOOK_SECRET'),
    ...(signingSecret === undefined || signingSecret === '' ? {} : { signingSecret }),
  },
  port,
);
process.stdout.write(`chat gateway on ${gateway.url}\n`);
