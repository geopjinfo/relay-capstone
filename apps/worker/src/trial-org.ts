// The hosted trial's demo org on a multi-mode stack (REQ-719, RUNBOOK "Demo account as an org"):
//   DATABASE_URL=<owner login> node dist/trial-org.js [--org org_trial] [--workspace ws_trial] [--name "Relay demo"]
// Run it after migrate, as often as you like: it adds only what is missing.
import { parseArgs } from 'node:util';
import {
  ConfigError,
  loadMigrateConfigFromProcess,
  loadShowcaseConfigFromProcess,
} from './config.js';
import { provisionTrialOrg } from './setup/trial-org.js';

// Same depth from src/ and dist/, as migrate.ts reads them.
const PACK_DATA = new URL('../../../pack/data/', import.meta.url);
const TEMPLATES = new URL('../../../templates/', import.meta.url);
const ORG_ID = /^org_[a-z0-9_]{1,40}$/;
const WORKSPACE_ID = /^ws_[a-z0-9_]{1,40}$/;

const line = (record: Record<string, unknown>): void => {
  process.stdout.write(`${JSON.stringify({ service: 'relay-trial-org', ...record })}\n`);
};

let databaseUrl: string;
let githubUrl: string;
let args: { org?: string; workspace?: string; name?: string };
try {
  ({ databaseUrl } = loadMigrateConfigFromProcess());
  ({ githubUrl } = loadShowcaseConfigFromProcess());
  ({ values: args } = parseArgs({
    options: { org: { type: 'string' }, workspace: { type: 'string' }, name: { type: 'string' } },
    strict: true,
  }));
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(err instanceof ConfigError ? 1 : 2);
}
if (
  (args.org !== undefined && !ORG_ID.test(args.org)) ||
  (args.workspace !== undefined && !WORKSPACE_ID.test(args.workspace)) ||
  (args.name !== undefined && (args.name.trim() === '' || args.name.length > 100))
) {
  process.stderr.write(
    'usage: trial-org [--org org_<a-z0-9_>] [--workspace ws_<a-z0-9_>] [--name <1 to 100 characters>]\n',
  );
  process.exit(2);
}
try {
  const result = await provisionTrialOrg({
    databaseUrl,
    ...(args.org === undefined ? {} : { orgId: args.org }),
    ...(args.workspace === undefined ? {} : { workspaceId: args.workspace }),
    ...(args.name === undefined ? {} : { name: args.name.trim() }),
    packDataDir: PACK_DATA,
    templatesDir: TEMPLATES,
    demoGithubUrl: githubUrl,
    log: (msg) => {
      line({ msg });
    },
  });
  line({ msg: 'trial org ready', ...result });
} catch (err) {
  line({ msg: 'trial org failed', err: err instanceof Error ? err.message : String(err) });
  process.exit(1);
}
