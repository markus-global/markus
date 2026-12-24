/**
 * Run the DSH CLI entry explicitly.
 *
 * DSH's `lib/bin.js` only auto-executes when `import.meta.main` is true. That
 * flag does not exist on every Node the desktop app may use (Electron 35 embeds
 * Node 22.16, where it is undefined), so the launcher imports the exported
 * `runCli()` and invokes it itself. Usage:
 *
 *   node dsh-run-cli.mjs /path/to/@deepseek-ai/dsh/lib/bin.js --profile cua-mcp
 */
import { pathToFileURL } from 'node:url';

const target = process.argv[2];
if (!target) {
  console.error('dsh-run-cli: missing DSH CLI entry path');
  process.exit(2);
}
// runCli() parses process.argv.slice(2); make it look like the original CLI invocation.
process.argv = [process.argv[0], target, ...process.argv.slice(3)];
const mod = await import(pathToFileURL(target).href);
if (typeof mod.runCli !== 'function') {
  console.error(`dsh-run-cli: ${target} does not export runCli()`);
  process.exit(2);
}
await mod.runCli();
