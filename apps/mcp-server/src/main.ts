import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { pino } from 'pino';
import { createRelayApi } from './clients/relay-api.js';
import { ConfigError, loadProcessConfig } from './config.js';
import { createRelayToolsService } from './services/relay-tools-service.js';
import { createRelayMcpServer } from './controllers/relay-tools.js';

// stdout carries the protocol, so every log line goes to stderr (REQ-134).
const logger = pino({ name: 'relay-mcp-server' }, pino.destination(2));

try {
  const config = loadProcessConfig();
  const tools = createRelayToolsService({
    api: createRelayApi({
      baseUrl: config.apiUrl,
      apiKey: config.apiKey,
      timeoutMs: config.httpTimeoutMs,
    }),
    consoleUrl: config.consoleUrl,
    workflowAllowlist: config.workflowAllowlist,
  });
  serveStdio(() => createRelayMcpServer(tools, '0.0.0'), {
    onerror: (err) => {
      logger.error({ err }, 'mcp transport error');
    },
  });
  logger.info(
    { api: config.apiUrl, allowlist: config.workflowAllowlist.length },
    'relay mcp server on stdio',
  );
} catch (err) {
  if (!(err instanceof ConfigError)) throw err;
  logger.fatal(err.message);
  process.exit(1);
}
