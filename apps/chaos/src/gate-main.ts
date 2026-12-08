// The Docker gate: the only chaos process with the socket mounted (REQ-491).
import { createServer } from 'node:http';
import { loadGateConfig } from './config.js';
import { dockerOverSocket } from './docker.js';
import { createGate } from './gate.js';
import { fileKillClock } from './kill-clock.js';
import { createLogger } from './logger.js';

const config = loadGateConfig();
const log = createLogger('relay-chaos-gate', config.LOG_LEVEL);
const handle = createGate({
  docker: dockerOverSocket(config.DOCKER_SOCKET),
  token: config.CHAOS_GATE_TOKEN,
  project: config.CHAOS_GATE_PROJECT,
  ...(config.CHAOS_GATE_STATE_FILE === undefined
    ? {}
    : { killClock: fileKillClock(config.CHAOS_GATE_STATE_FILE) }),
  minGapMs: config.CHAOS_KILL_GAP_MS,
  restartAfterMs: config.CHAOS_RESTART_AFTER_MS,
  log,
});
const server = createServer((req, res) => void handle(req, res));
server.listen(config.CHAOS_GATE_PORT, config.CHAOS_GATE_HOST, () => {
  log.info({ port: config.CHAOS_GATE_PORT }, 'chaos gate listening');
});
for (const signal of ['SIGTERM', 'SIGINT'] as const)
  process.once(signal, () => server.close(() => process.exit(0)));
