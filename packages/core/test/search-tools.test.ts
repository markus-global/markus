import { describe, it, expect, afterAll } from 'vitest';
import { createGrepTool, createGlobTool, createListDirectoryTool, globToRegExp, grepInFiles } from '../src/tools/search.js';
import { resolve, join } from 'node:path';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';

describe('globToRegExp', () => {
  it('matches **/*.mp3 against nested audio files', () => {
    const re = globToRegExp('**/*.mp3');
    expect(re.test('audio/tts-1.mp3')).toBe(true);
    expect(re.test('tts-1.mp3')).toBe(true);
    expect(re.test('audio/tts-1.wav')).toBe(false);
  });
});

const WORKSPACE = resolve(import.meta.dirname, '..');

describe('Search Tools', () => {
  describe('grep_search', () => {
    const grep = createGrepTool(WORKSPACE);

    it('should find pattern matches in files', async () => {
      const result = await grep.execute({ pattern: 'createGrepTool', include: '*.ts' });
      const parsed = JSON.parse(result);
      expect(parsed.status).toBe('success');
      expect(parsed.results).toContain('createGrepTool');
    });

    it('should return no matches for nonexistent pattern', async () => {
      // Search only in a specific file that won't contain this pattern
      const result = await grep.execute({ pattern: 'z9q8w7e6r5t4y3', path: 'package.json' });
      const parsed = JSON.parse(result);
      expect(parsed.status).toBe('success');
      expect(parsed.matchCount === 0 || parsed.results === '').toBe(true);
    });

    it('should support case-insensitive search', async () => {
      const result = await grep.execute({ pattern: 'CREATEGREPTOOL', case_insensitive: true, include: '*.ts' });
      const parsed = JSON.parse(result);
      expect(parsed.status).toBe('success');
      expect(parsed.results).toContain('createGrepTool');
    });

    it('should respect include glob filter', async () => {
      const result = await grep.execute({ pattern: 'describe', include: '*.test.ts', max_results: 5 });
      const parsed = JSON.parse(result);
      expect(parsed.status).toBe('success');
      expect(parsed.results).toBeTruthy();
    });

    it('should allow reading outside workspace (read-only tools are unrestricted)', async () => {
      const tool = createGrepTool('/tmp/workspace');
      const result = await tool.execute({ pattern: 'localhost', path: '/etc/hosts' });
      const parsed = JSON.parse(result);
      expect(parsed.status).not.toBe('denied');
    });
  });

  describe('glob_find', () => {
    const glob = createGlobTool(WORKSPACE);

    it('should find TypeScript files', async () => {
      const result = await glob.execute({ pattern: 'search.ts', path: 'src/tools', max_results: 20 });
      const parsed = JSON.parse(result);
      expect(parsed.status).toBe('success');
      expect(parsed.fileCount).toBeGreaterThan(0);
      expect(parsed.files.some((f: string) => f.includes('search.ts'))).toBe(true);
    });

    it('should find test files', async () => {
      const result = await glob.execute({ pattern: '*.test.ts', path: 'test', max_results: 50 });
      const parsed = JSON.parse(result);
      expect(parsed.status).toBe('success');
      expect(parsed.fileCount).toBeGreaterThan(0);
    });

    it('should return empty for nonexistent pattern', async () => {
      const result = await glob.execute({ pattern: '*.nonexistent_ext_xyz' });
      const parsed = JSON.parse(result);
      expect(parsed.status).toBe('success');
      expect(parsed.fileCount).toBe(0);
    });

    it('should support **/*.ext recursive globs (not find -name)', async () => {
      const result = await glob.execute({ pattern: '**/search-tools.test.ts', path: 'test', max_results: 20 });
      const parsed = JSON.parse(result);
      expect(parsed.status).toBe('success');
      expect(parsed.fileCount).toBeGreaterThan(0);
      expect(parsed.files.some((f: string) => f.endsWith('search-tools.test.ts'))).toBe(true);
    });

    it('should allow reading outside workspace (read-only tools are unrestricted)', async () => {
      const tool = createGlobTool('/tmp/workspace');
      const result = await tool.execute({ pattern: '*.ts', path: '/etc' });
      const parsed = JSON.parse(result);
      expect(parsed.status).not.toBe('denied');
    });
  });

  describe('list_directory', () => {
    const listDir = createListDirectoryTool(WORKSPACE);

    it('should list workspace root', async () => {
      const result = await listDir.execute({ depth: 1 });
      const parsed = JSON.parse(result);
      expect(parsed.status).toBe('success');
      expect(parsed.tree).toContain('src/');
      expect(parsed.tree).toContain('test/');
      expect(parsed.summary).toMatch(/\d+ directories, \d+ files/);
    });

    it('should list a subdirectory', async () => {
      const result = await listDir.execute({ path: 'src/tools', depth: 1 });
      const parsed = JSON.parse(result);
      expect(parsed.status).toBe('success');
      expect(parsed.tree).toContain('search.ts');
    });

    it('should skip node_modules and .git', async () => {
      const result = await listDir.execute({ depth: 1 });
      const parsed = JSON.parse(result);
      expect(parsed.tree).not.toContain('node_modules');
      expect(parsed.tree).not.toContain('.git');
    });

    it('should handle nonexistent directory', async () => {
      const result = await listDir.execute({ path: 'nonexistent_dir_xyz' });
      const parsed = JSON.parse(result);
      expect(parsed.status).toBe('error');
    });

    it('should allow reading outside workspace (read-only tools are unrestricted)', async () => {
      const tool = createListDirectoryTool('/tmp/workspace');
      const result = await tool.execute({ path: '/etc' });
      const parsed = JSON.parse(result);
      expect(parsed.status).not.toBe('denied');
    });
  });
});

describe('grep_search · in-process scanner (no rg / grep on the host)', () => {
  const root = mkdtempSync(join(tmpdir(), 'markus-grep-'));
  mkdirSync(join(root, 'src'), { recursive: true });
  writeFileSync(join(root, 'src', 'alpha.ts'), 'const needle = 1;\nexport const other = 2;\n');
  writeFileSync(join(root, 'src', 'beta.md'), '# needle heading\nnothing else\n');
  writeFileSync(join(root, 'bin.dat'), 'needle\u0000binary\n');

  afterAll(() => {
    // best effort; temp dir under os.tmpdir()
    try { writeFileSync(join(root, 'gone'), ''); } catch { /* ignore */ }
  });

  it('finds matches in nested files with path:line:text', () => {
    const r = grepInFiles({ target: root, pattern: 'needle', maxResults: 30, contextLines: 0 });
    expect(r.matchCount).toBe(2); // alpha.ts + beta.md, the NUL file is skipped
    expect(r.results).toContain('src/alpha.ts:1:const needle = 1;');
    expect(r.results).toContain('src/beta.md:1:# needle heading');
    expect(r.results).not.toContain('bin.dat');
  });

  it('honours include, case_insensitive, context_lines and max_results', () => {
    const onlyTs = grepInFiles({ target: root, pattern: 'needle', include: '*.ts', maxResults: 30, contextLines: 1 });
    expect(onlyTs.matchCount).toBe(1);
    expect(onlyTs.results).toContain('src/alpha.ts-2-export const other = 2;');

    const ci = grepInFiles({ target: root, pattern: 'NEEDLE', caseInsensitive: true, include: '*.ts', maxResults: 30, contextLines: 0 });
    expect(ci.matchCount).toBe(1);

    const capped = grepInFiles({ target: root, pattern: 'needle', maxResults: 1, contextLines: 0 });
    expect(capped.matchCount).toBe(1);
    expect(capped.truncated).toBe(true);
  });

  it('rejects an invalid regex with a readable error', () => {
    expect(() => grepInFiles({ target: root, pattern: '(', maxResults: 10, contextLines: 0 })).toThrow(/invalid regex/);
  });

  it('grep_search still works when neither rg nor grep can be found (Windows)', async () => {
    const prevPath = process.env.PATH;
    process.env.PATH = '';
    try {
      const tool = createGrepTool(WORKSPACE);
      const parsed = JSON.parse(await tool.execute({ pattern: 'createGrepTool', include: '*.ts' }));
      expect(parsed.status).toBe('success');
      expect(parsed.results).toContain('createGrepTool');
    } finally {
      process.env.PATH = prevPath;
    }
  });
});
