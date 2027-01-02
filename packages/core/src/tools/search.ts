import { execFile } from 'node:child_process';
import { resolve, relative, basename, sep } from 'node:path';
import { readdirSync, statSync, existsSync, readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import type { PathAccessPolicy } from '@markus/shared';
import type { AgentToolHandler } from '../agent.js';

const execFileAsync = promisify(execFile);

/**
 * Convert a glob pattern to a RegExp that matches POSIX-style relative paths.
 * Supports `*`, `?`, and recursive `**` globs (e.g. star-star slash star.mp3).
 */
export function globToRegExp(pattern: string): RegExp {
  let i = 0;
  let out = '^';
  const p = pattern.replace(/\\/g, '/');
  while (i < p.length) {
    const c = p[i]!;
    if (c === '*') {
      if (p[i + 1] === '*') {
        // ** or **/
        if (p[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 3;
        } else {
          out += '.*';
          i += 2;
        }
      } else {
        out += '[^/]*';
        i += 1;
      }
    } else if (c === '?') {
      out += '[^/]';
      i += 1;
    } else if ('+.^${}()|[]'.includes(c)) {
      out += `\\${c}`;
      i += 1;
    } else {
      out += c;
      i += 1;
    }
  }
  out += '$';
  return new RegExp(out);
}

function walkMatchingFiles(
  dir: string,
  targetRoot: string,
  matches: (relFromTarget: string, fileName: string, fullPath: string) => boolean,
  maxResults: number,
  out: string[],
): void {
  if (out.length >= maxResults) return;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (out.length >= maxResults) return;
    if (name === 'node_modules' || name === '.git' || name === 'dist' || name === 'build') continue;
    const full = resolve(dir, name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      walkMatchingFiles(full, targetRoot, matches, maxResults, out);
    } else if (st.isFile()) {
      const relFromTarget = relative(targetRoot, full).split(sep).join('/');
      if (matches(relFromTarget, name, full.split(sep).join('/'))) {
        out.push(full);
      }
    }
  }
}

/** Files bigger than this are skipped by the in-process scanner. */
const MAX_SCAN_FILE_BYTES = 2 * 1024 * 1024;
/** A NUL byte inside this many leading chars marks a binary file. */
const BINARY_SNIFF_CHARS = 8000;

export interface JsGrepResult {
  matchCount: number;
  results: string;
  truncated: boolean;
}

/**
 * In-process grep — no host binary involved.
 *
 * `grep_search` used to fall back to `execFile('grep', …)` when ripgrep was not
 * installed. Windows ships neither `rg` nor `grep`, so every call there ended in
 * `spawn grep ENOENT` (rc.8 Windows report P1). The tool must not depend on
 * what happens to be on PATH: walk the tree, read the files, test each line.
 *
 * Output mirrors ripgrep's shape: `path:line:text` for matches and
 * `path-line-text` for context lines.
 */
export function grepInFiles(opts: {
  target: string;
  pattern: string;
  include?: string;
  caseInsensitive?: boolean;
  maxResults: number;
  contextLines: number;
}): JsGrepResult {
  const { target, pattern, include, caseInsensitive, maxResults, contextLines } = opts;
  let re: RegExp;
  try {
    re = new RegExp(pattern, caseInsensitive ? 'i' : '');
  } catch (err) {
    throw new Error(`invalid regex "${pattern}": ${String(err)}`);
  }
  const includeRe = include ? globToRegExp(include) : null;

  let targetStat: ReturnType<typeof statSync>;
  try {
    targetStat = statSync(target);
  } catch {
    throw new Error(`No such file or directory: ${target}`);
  }

  let files: string[];
  if (targetStat.isFile()) {
    files = [target];
  } else {
    files = [];
    walkMatchingFiles(target, target, (rel, name) => {
      if (!includeRe) return true;
      return includeRe.test(rel) || includeRe.test(name);
    }, Number.MAX_SAFE_INTEGER, files);
  }

  const out: string[] = [];
  let matchCount = 0;
  let truncated = false;
  const baseDir = targetStat.isFile() ? resolve(target, '..') : target;

  for (const file of files) {
    if (matchCount >= maxResults) { truncated = true; break; }
    let size: number;
    try { size = statSync(file).size; } catch { continue; }
    if (size > MAX_SCAN_FILE_BYTES) continue;
    let text: string;
    try { text = readFileSync(file, 'utf8'); } catch { continue; }
    if (text.slice(0, BINARY_SNIFF_CHARS).includes('\u0000')) continue;
    const display = targetStat.isFile()
      ? basename(file)
      : relative(baseDir, file).split(sep).join('/');
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (matchCount >= maxResults) { truncated = true; break; }
      const line = lines[i]!;
      if (!re.test(line)) continue;
      matchCount += 1;
      if (contextLines > 0) {
        for (let c = Math.max(0, i - contextLines); c < i; c += 1) {
          out.push(`${display}-${c + 1}-${lines[c] ?? ''}`);
        }
      }
      out.push(`${display}:${i + 1}:${line}`);
      if (contextLines > 0) {
        for (let c = i + 1; c <= Math.min(lines.length - 1, i + contextLines); c += 1) {
          out.push(`${display}-${c + 1}-${lines[c] ?? ''}`);
        }
      }
    }
  }
  return { matchCount, results: out.join('\n'), truncated };
}

/** Read-only search tools can access any path — no restrictions on reads by design */
function isPathAccessible(_resolvedPath: string, _workspacePath?: string, _policy?: PathAccessPolicy): boolean {
  return true;
}

/**
 * Ripgrep-based search tool. Falls back to native grep if rg is not installed.
 */
export function createGrepTool(workspacePath?: string, policy?: PathAccessPolicy): AgentToolHandler {
  return {
    name: 'grep_search',
    description: 'Search file contents using regex patterns. Fast ripgrep-based search across the codebase. Use this to find function definitions, imports, string occurrences, etc.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regex pattern to search for' },
        path: { type: 'string', description: 'Directory or file to search in (default: workspace root)' },
        include: { type: 'string', description: 'Glob pattern to filter files, e.g. "*.ts" or "*.py"' },
        case_insensitive: { type: 'boolean', description: 'Case-insensitive search (default: false)' },
        max_results: { type: 'number', description: 'Maximum number of matches to return (default: 30)' },
        context_lines: { type: 'number', description: 'Number of context lines around each match (default: 1)' },
      },
      required: ['pattern'],
    },

    async execute(args: Record<string, unknown>): Promise<string> {
      const pattern = args['pattern'] as string;
      const searchPath = args['path'] as string | undefined;
      const include = args['include'] as string | undefined;
      const caseInsensitive = args['case_insensitive'] as boolean | undefined;
      const maxResults = (args['max_results'] as number) ?? 30;
      const contextLines = (args['context_lines'] as number) ?? 1;

      const basePath = workspacePath ?? process.cwd();
      const target = searchPath ? resolve(basePath, searchPath) : basePath;

      if (!isPathAccessible(target, workspacePath, policy)) {
        return JSON.stringify({ status: 'denied', error: 'Search path must be within an accessible workspace zone' });
      }

      // Try ripgrep first, fall back to grep
      const rgArgs = [
        '--no-heading', '--line-number', '--color=never',
        '-C', String(contextLines),
        '-m', String(maxResults),
      ];
      if (caseInsensitive) rgArgs.push('-i');
      if (include) rgArgs.push('--glob', include);
      rgArgs.push(pattern, target);

      try {
        const { stdout } = await execFileAsync('rg', rgArgs, {
          timeout: 15_000,
          maxBuffer: 5 * 1024 * 1024,
          cwd: basePath,
        });
        const lines = stdout.trim().split('\n');
        const truncated = lines.length > maxResults * (contextLines * 2 + 1);

        return JSON.stringify({
          status: 'success',
          matchCount: lines.filter(l => !l.startsWith('--')).length,
          results: stdout.trim().slice(0, 16_000),
          truncated,
        });
      } catch (rgErr) {
        const err = rgErr as { code?: number; stdout?: string; stderr?: string };
        if (err.code === 1 && !err.stderr) {
          return JSON.stringify({ status: 'success', matchCount: 0, results: '', message: 'No matches found' });
        }
        // ripgrep unavailable (Windows ships neither rg nor grep, so this used
        // to be `spawn grep ENOENT`): scan in-process instead of shelling out.
        try {
          const js = grepInFiles({ target, pattern, include, caseInsensitive, maxResults, contextLines });
          if (js.matchCount === 0) {
            return JSON.stringify({ status: 'success', matchCount: 0, results: '', message: 'No matches found' });
          }
          return JSON.stringify({
            status: 'success',
            matchCount: js.matchCount,
            results: js.results.slice(0, 16_000),
            truncated: js.truncated,
          });
        } catch (jsErr) {
          return JSON.stringify({ status: 'error', error: `Search failed: ${String(jsErr)}` });
        }
      }
    },
  };
}

/**
 * Glob-based file finder. Uses native filesystem traversal.
 */
export function createGlobTool(workspacePath?: string, policy?: PathAccessPolicy): AgentToolHandler {
  return {
    name: 'glob_find',
    description: 'Find files by name pattern (glob). Use this to locate files by extension, name, or path pattern. Examples: "*.ts", "**/*.test.ts", "src/**/index.*"',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Glob pattern, e.g. "*.ts", "**/*.test.ts", "src/**/*.tsx"' },
        path: { type: 'string', description: 'Base directory to search from (default: workspace root)' },
        max_results: { type: 'number', description: 'Maximum files to return (default: 100)' },
      },
      required: ['pattern'],
    },

    async execute(args: Record<string, unknown>): Promise<string> {
      const pattern = args['pattern'] as string;
      const searchPath = args['path'] as string | undefined;
      const maxResults = (args['max_results'] as number) ?? 100;

      const basePath = workspacePath ?? process.cwd();
      // Absolute paths (e.g. ~/.markus/generated) must not be joined under workspace.
      const target = searchPath
        ? (searchPath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(searchPath)
          ? resolve(searchPath)
          : resolve(basePath, searchPath))
        : basePath;

      if (!isPathAccessible(target, workspacePath, policy)) {
        return JSON.stringify({ status: 'denied', error: 'Search path must be within an accessible workspace zone' });
      }

      if (!existsSync(target)) {
        return JSON.stringify({ status: 'error', error: `Directory not found: ${target}` });
      }

      try {
        // IMPORTANT: do NOT pass globs like **/*.mp3 to `find -name` — find's
        // -name only matches the basename and does not treat ** as recursive.
        const normalized = pattern.replace(/\\/g, '/');
        const matcher = globToRegExp(normalized);
        const nameOnly = !normalized.includes('/') || /^\*\*\//.test(normalized);
        const nameMatcher = nameOnly ? globToRegExp(basename(normalized)) : null;

        const matched: string[] = [];
        walkMatchingFiles(
          target,
          target,
          (relFromTarget, fileName, fullPosix) =>
            matcher.test(relFromTarget)
            || matcher.test(fullPosix)
            || !!nameMatcher?.test(fileName),
          maxResults,
          matched,
        );

        // Prefer paths relative to workspace when inside it; otherwise keep absolute.
        const files = matched.map(f => {
          const rel = relative(basePath, f);
          return rel && !rel.startsWith('..') ? rel.split(sep).join('/') : f;
        });

        return JSON.stringify({
          status: 'success',
          fileCount: files.length,
          files,
          truncated: files.length >= maxResults,
        });
      } catch (error) {
        return JSON.stringify({ status: 'error', error: `Glob search failed: ${String(error)}` });
      }
    },
  };
}

/**
 * Directory listing tool with tree-like output.
 */
export function createListDirectoryTool(workspacePath?: string, policy?: PathAccessPolicy): AgentToolHandler {
  return {
    name: 'list_directory',
    description: 'List directory contents with file sizes and types. Provides a tree-like view of the project structure. Use this before reading files to understand the codebase layout.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory path to list (default: workspace root)' },
        depth: { type: 'number', description: 'Max depth for recursive listing (default: 2, max: 5)' },
        show_hidden: { type: 'boolean', description: 'Show hidden files/dirs (default: false)' },
      },
      required: [],
    },

    async execute(args: Record<string, unknown>): Promise<string> {
      const dirPath = args['path'] as string | undefined;
      const maxDepth = Math.min((args['depth'] as number) ?? 2, 5);
      const showHidden = args['show_hidden'] as boolean ?? false;

      const basePath = workspacePath ?? process.cwd();
      const target = dirPath ? resolve(basePath, dirPath) : basePath;

      if (!isPathAccessible(target, workspacePath, policy)) {
        return JSON.stringify({ status: 'denied', error: 'Path must be within an accessible workspace zone' });
      }

      if (!existsSync(target)) {
        return JSON.stringify({ status: 'error', error: `Directory not found: ${target}` });
      }

      const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '__pycache__', '.cache', 'coverage', '.turbo']);
      const lines: string[] = [];
      let fileCount = 0;
      let dirCount = 0;

      function walk(dir: string, prefix: string, depth: number) {
        if (depth > maxDepth || fileCount + dirCount > 500) return;

        let entries: string[];
        try {
          entries = readdirSync(dir).sort();
        } catch {
          return;
        }

        if (!showHidden) {
          entries = entries.filter(e => !e.startsWith('.'));
        }

        entries = entries.filter(e => !SKIP_DIRS.has(e));

        for (let i = 0; i < entries.length; i++) {
          const name = entries[i]!;
          const fullPath = resolve(dir, name);
          const isLast = i === entries.length - 1;
          const connector = isLast ? '└── ' : '├── ';

          try {
            const stat = statSync(fullPath);
            if (stat.isDirectory()) {
              dirCount++;
              lines.push(`${prefix}${connector}${name}/`);
              walk(fullPath, prefix + (isLast ? '    ' : '│   '), depth + 1);
            } else {
              fileCount++;
              const sizeKB = (stat.size / 1024).toFixed(1);
              lines.push(`${prefix}${connector}${name}  (${sizeKB} KB)`);
            }
          } catch {
            lines.push(`${prefix}${connector}${name}  [access denied]`);
          }
        }
      }

      const rootName = relative(basePath, target) || '.';
      lines.push(`${rootName}/`);
      walk(target, '', 0);

      return JSON.stringify({
        status: 'success',
        path: target,
        tree: lines.join('\n'),
        summary: `${dirCount} directories, ${fileCount} files`,
      });
    },
  };
}
