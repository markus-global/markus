import process from 'node:process';
import { Command, Option } from 'commander';
import { APP_VERSION, checkForUpdate, loadEnvFile } from '@markus/shared';
import { setGlobalJson, installEpipeGuard } from './output.js';

// Populate process.env before anything reads it. Single implementation in
// @markus/shared: canonical `~/.markus/.env` first (installed clients), then a
// legacy `<cwd>/.env` for developer checkouts. Never overrides existing values.
loadEnvFile();

// `markus ... | head` / a broken downstream pipe must exit 0, not throw EPIPE.
installEpipeGuard();

// Handle -v / --version with update check before Commander takes over
const versionArg = process.argv[2];
if (versionArg === '-v' || versionArg === '--version' || versionArg === '-V') {
  console.log(`v${APP_VERSION}`);
  checkForUpdate().then(info => {
    if (info.updateAvailable) {
      console.log(`\n  \x1b[33m⬆ Update available: v${info.latestVersion}\x1b[0m`);
      console.log(`  Run \x1b[1mnpm i -g @markus-global/cli\x1b[0m to upgrade`);
    }
    process.exit(0);
  }).catch(() => process.exit(0));
} else {

const program = new Command();

program
  .name('markus')
  .description('Markus — AI Digital Employees Platform CLI')
  .version(`v${APP_VERSION}`, '-v, --version')
  // Human API client options stay for the hidden admin break-glass commands,
  // but are not part of the regular simplified help: humans use the Web UI.
  .addOption(new Option('-s, --server <url>', 'API server URL').default(process.env['MARKUS_API_URL'] || 'http://localhost:8056').hideHelp())
  .addOption(new Option('-k, --api-key <key>', 'API key for authentication').hideHelp())
  .addOption(new Option('--json', 'Output in JSON format').hideHelp())
  .option('-c, --config <path>', 'Path to markus.json config file')
  .option('-p, --port <number>', 'API server port override (start command)')
  .hook('preAction', (_thisCommand, actionCommand) => {
    const opts = actionCommand.optsWithGlobals();
    if (opts.json) setGlobalJson(true);
  });

// Lazy-load only the human lifecycle/config surface + the agent tool gateway.
// The human business CRUD commands (agent/task/requirement/project/skill)
// and the separate model/auth/provider clients were retired: the Web UI and
// the agent's `markus tool` gateway are the canonical interfaces. Their
// modules remain importable for tests/tooling, but are not registered.
async function registerCommands() {
  const { registerStartCommand } = await import('./commands/start.js');
  registerStartCommand(program);

  const { registerInitCommand } = await import('./commands/init.js');
  registerInitCommand(program);

  const { registerDoctorCommand } = await import('./commands/doctor.js');
  registerDoctorCommand(program);

  const { registerUpdateCommand } = await import('./commands/update.js');
  registerUpdateCommand(program);

  const { registerToolCommands } = await import('./commands/tool.js');
  registerToolCommands(program);

  // Internal process supervision (systemd/self-host only) stays off top-level help.
  const admin = program.command('admin', { hidden: true }).description('Internal process supervision');
  const { registerSystemCommands } = await import('./commands/system.js');
  registerSystemCommands(admin);
  const { registerSuperviseCommand } = await import('./commands/supervise.js');
  registerSuperviseCommand(admin);
}

registerCommands()
  .then(() => program.parseAsync(process.argv))
  .catch(error => {
    console.error('Fatal error:', error);
    process.exit(1);
  });

} // end of version-check else block
