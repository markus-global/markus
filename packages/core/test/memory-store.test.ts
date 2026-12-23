import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { MemoryStore, sanitizeSectionBody } from '../src/memory/store.js';
import {
  MEMORY_MD_CURATED_MAX_CHARS,
  MEMORY_MD_CURATED_HARD_MAX_CHARS,
  MEMORY_MD_SECTION_MAX_CHARS,
} from '@markus/shared';
import type { MemoryEntry, ConversationSession } from '../src/memory/types.js';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'memory-store-test-'));
}

function rmdir(dir: string) {
  fs.rmSync(dir, { recursive: true, force: true });
}

// =============================================================================
// Long-term MEMORY.md: write result / refusal (B1)
// =============================================================================

describe('MemoryStore — addLongTermMemory result (B1)', () => {
  let tmp: string;
  let store: MemoryStore;

  beforeEach(() => {
    tmp = makeTempDir();
    store = new MemoryStore(tmp);
  });
  afterEach(() => rmdir(tmp));

  it('returns { ok: true } on a normal write', () => {
    const res = store.addLongTermMemory('Project Facts', 'The build tool is pnpm.');
    expect(res).toEqual({ ok: true });
  });

  it('stops new sections at the budget ceiling instead of silently rebalancing (H19)', () => {
    // Each body is ≤ the per-section cap, so individual writes are accepted until the
    // TOTAL reaches the budget; from then on ADDING a section is refused (nothing is
    // archived or rewritten behind the caller's back).
    const big = 'x'.repeat(2500);
    let refused: { ok: boolean; reason?: string } | null = null;
    for (let i = 0; i < 12; i++) {
      const r = store.addLongTermMemory(`Section ${i}`, big);
      if (!r.ok) { refused = r; break; }
    }
    expect(refused).toBeTruthy();
    expect(refused!.reason).toMatch(/ceiling|budget|上限/i);
    const curated = store.getLongTermMemory();
    expect(curated.length).toBeLessThanOrEqual(MEMORY_MD_CURATED_MAX_CHARS + 2500);
    // No silent rewrite: every full body survives, no pointer stubs, no archive file.
    expect(curated).not.toContain('_[archived');
    expect(fs.existsSync(path.join(tmp, 'knowledge-archive.md'))).toBe(false);
  });
});

// =============================================================================
// Semantic Memory: Observation Buffer (memories.json)
// =============================================================================

describe('MemoryStore — Semantic: observation buffer', () => {
  let tmp: string;
  let store: MemoryStore;

  beforeEach(() => {
    tmp = makeTempDir();
    store = new MemoryStore(tmp);
  });
  afterEach(() => rmdir(tmp));

  it('addEntry persists and getEntries retrieves', () => {
    store.addEntry({ id: 'e1', timestamp: '2024-01-01', type: 'fact', content: 'hello world' });
    const entries = store.getEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0].id).toBe('e1');
    expect(entries[0].content).toBe('hello world');
  });

  it('getEntries filters by type', () => {
    store.addEntry({ id: 'e1', timestamp: '2024-01-01', type: 'fact', content: 'a fact' });
    store.addEntry({ id: 'e2', timestamp: '2024-01-01', type: 'note', content: 'a note' });
    store.addEntry({ id: 'e3', timestamp: '2024-01-01', type: 'fact', content: 'another fact' });

    expect(store.getEntries('fact')).toHaveLength(2);
    expect(store.getEntries('note')).toHaveLength(1);
    expect(store.getEntries('task_result')).toHaveLength(0);
  });

  it('getEntries respects limit (returns last N)', () => {
    for (let i = 0; i < 10; i++) {
      store.addEntry({ id: `e${i}`, timestamp: '2024-01-01', type: 'note', content: `item ${i}` });
    }
    const last3 = store.getEntries(undefined, 3);
    expect(last3).toHaveLength(3);
    expect(last3[0].content).toBe('item 7');
    expect(last3[2].content).toBe('item 9');
  });

  it('search finds entries by substring (case-insensitive)', () => {
    store.addEntry({ id: 'e1', timestamp: '2024-01-01', type: 'fact', content: 'TypeScript is great' });
    store.addEntry({ id: 'e2', timestamp: '2024-01-01', type: 'fact', content: 'Python is popular' });

    expect(store.search('typescript')).toHaveLength(1);
    expect(store.search('is')).toHaveLength(2);
    expect(store.search('rust')).toHaveLength(0);
  });

  it('search matches keywords independently (not whole-phrase-only)', () => {
    store.addEntry({
      id: 'e1',
      timestamp: '2024-01-01',
      type: 'insight',
      content: 'Use BIP-39 checksums when validating wallet seed phrases. Weak entropy fails entropy_check.',
    });
    store.addEntry({
      id: 'e2',
      timestamp: '2024-01-01',
      type: 'note',
      content: 'Unrelated cooking recipe for pasta',
    });

    const hits = store.search('seed entropy detection entropy_check weak seed detection BIP-39');
    expect(hits.some((h) => h.id === 'e1')).toBe(true);
    expect(hits.some((h) => h.id === 'e2')).toBe(false);
    expect(hits[0]?.id).toBe('e1');
  });

  it('search includes curated knowledge.md sections', () => {
    store.addLongTermMemory(
      'Crypto Security Tool Building',
      'Key Lessons:\n- Detect weak seed entropy before BIP-39 mnemonic generation.\n- Run entropy_check on candidate seeds.',
    );
    store.addEntry({
      id: 'obs1',
      timestamp: '2024-01-01',
      type: 'note',
      content: 'unrelated observation about standup notes',
    });

    const hits = store.search('BIP-39 entropy_check weak seed');
    expect(hits.some((h) => h.id.startsWith('curated_'))).toBe(true);
    expect(hits.some((h) => String(h.metadata?.section ?? '').includes('Crypto'))).toBe(true);
  });

  it('removeEntries removes by ID and persists', () => {
    store.addEntry({ id: 'e1', timestamp: '2024-01-01', type: 'fact', content: 'keep' });
    store.addEntry({ id: 'e2', timestamp: '2024-01-01', type: 'fact', content: 'remove' });
    store.addEntry({ id: 'e3', timestamp: '2024-01-01', type: 'fact', content: 'keep too' });

    const removed = store.removeEntries(['e2']);
    expect(removed).toBe(1);
    expect(store.getEntries()).toHaveLength(2);

    const reloaded = new MemoryStore(tmp);
    expect(reloaded.getEntries()).toHaveLength(2);
  });

  it('replaceEntries atomically removes and adds', () => {
    store.addEntry({ id: 'e1', timestamp: '2024-01-01', type: 'fact', content: 'old1' });
    store.addEntry({ id: 'e2', timestamp: '2024-01-01', type: 'fact', content: 'old2' });
    store.addEntry({ id: 'e3', timestamp: '2024-01-01', type: 'fact', content: 'keep' });

    store.replaceEntries(['e1', 'e2'], {
      id: 'merged', timestamp: '2024-01-01', type: 'note', content: 'merged content',
    });

    const entries = store.getEntries();
    expect(entries).toHaveLength(2);
    expect(entries.map(e => e.id).sort()).toEqual(['e3', 'merged']);
  });

  it('getEntriesByTag filters by metadata.tags', () => {
    store.addEntry({ id: 'e1', timestamp: '2024-01-01', type: 'note', content: 'tagged', metadata: { tags: ['insight'] } });
    store.addEntry({ id: 'e2', timestamp: '2024-01-01', type: 'note', content: 'untagged' });
    store.addEntry({ id: 'e3', timestamp: '2024-01-01', type: 'note', content: 'also tagged', metadata: { tags: ['insight', 'domain:ts'] } });

    expect(store.getEntriesByTag('insight')).toHaveLength(2);
    expect(store.getEntriesByTag('domain:ts')).toHaveLength(1);
    expect(store.getEntriesByTag('nonexistent')).toHaveLength(0);
  });

  it('removeEntriesByTag removes all entries with matching tag', () => {
    store.addEntry({ id: 'e1', timestamp: '2024-01-01', type: 'note', content: 'a', metadata: { tags: ['temp'] } });
    store.addEntry({ id: 'e2', timestamp: '2024-01-01', type: 'note', content: 'b', metadata: { tags: ['keep'] } });
    store.addEntry({ id: 'e3', timestamp: '2024-01-01', type: 'note', content: 'c', metadata: { tags: ['temp'] } });

    const removed = store.removeEntriesByTag('temp');
    expect(removed).toBe(2);
    expect(store.getEntries()).toHaveLength(1);
    expect(store.getEntries()[0].id).toBe('e2');
  });

  it('persists entries to disk and reloads on construction', () => {
    store.addEntry({ id: 'persist-test', timestamp: '2024-01-01', type: 'fact', content: 'survives restart' });

    const reloaded = new MemoryStore(tmp);
    const entries = reloaded.getEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0].content).toBe('survives restart');
  });

  it('sanitizes malformed entries on load', () => {
    const memFile = path.join(tmp, 'memories.json');
    fs.writeFileSync(memFile, JSON.stringify([
      { id: 'ok', type: 'fact', content: 'valid', timestamp: '2024-01-01' },
      { id: 'bad-type', type: 'INVALID', content: 'bad type', timestamp: '2024-01-01' },
      { id: '', type: 'fact', content: 'empty id' },
      'not-an-object',
    ]));

    const loaded = new MemoryStore(tmp);
    const entries = loaded.getEntries();
    expect(entries).toHaveLength(2);
    expect(entries[0].type).toBe('fact');
    expect(entries[1].type).toBe('note');
  });
});

// =============================================================================
// Semantic Memory: Curated Knowledge (MEMORY.md)
// =============================================================================

describe('MemoryStore — Semantic: knowledge.md', () => {
  let tmp: string;
  let store: MemoryStore;

  beforeEach(() => {
    tmp = makeTempDir();
    store = new MemoryStore(tmp);
  });
  afterEach(() => rmdir(tmp));

  it('addLongTermMemory creates new section', () => {
    store.addLongTermMemory('conventions', 'Use kebab-case for file names.');
    const content = store.getLongTermMemory();
    expect(content).toContain('## conventions');
    expect(content).toContain('Use kebab-case');
  });

  it('addLongTermMemory replaces existing section', () => {
    store.addLongTermMemory('procedures', 'Step 1: init');
    store.addLongTermMemory('procedures', 'Step 1: init\nStep 2: build');

    const section = store.getLongTermSection('procedures');
    expect(section).toContain('Step 2: build');
    expect(section.match(/Step 1/g)).toHaveLength(1);
  });

  it('getLongTermSection returns empty string for missing section', () => {
    store.addLongTermMemory('existing', 'data');
    expect(store.getLongTermSection('nonexistent')).toBe('');
  });

  it('getLongTermMemoryExcluding omits specified sections', () => {
    store.addLongTermMemory('keep', 'important');
    store.addLongTermMemory('remove', 'not needed');

    const filtered = store.getLongTermMemoryExcluding(['remove']);
    expect(filtered).toContain('important');
    expect(filtered).not.toContain('not needed');
  });

  it('rejects a section body over the per-section limit instead of truncating (no silent loss)', () => {
    const longContent = 'x'.repeat(5000);
    const res = store.addLongTermMemory('big', longContent);
    expect(res.ok).toBe(false);
    expect(res.reason ?? '').toContain('per-section limit');
    // Nothing partial was written.
    expect(store.getLongTermSection('big')).toBe('');
  });

  it('refuses a NEW section once the total reaches the budget (never silently archives)', () => {
    for (let i = 0; i < 6; i++) {
      store.addLongTermMemory(`section-${i}`, 'a'.repeat(2500));
    }
    const res = store.addLongTermMemory('overflow', 'b'.repeat(2500));
    // 7 × ~2512 would be 17 500 → over the budget: adding a NEW section is refused.
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/ceiling|budget|上限/i);
    const curated = store.getLongTermMemory();
    expect(curated).not.toContain('## overflow');
    expect(curated).not.toContain('_[archived');
  });

  it('persists knowledge.md to disk', () => {
    store.addLongTermMemory('test', 'persisted');
    expect(store.getStoreFileName()).toBe('knowledge.md');
    expect(fs.existsSync(path.join(tmp, 'knowledge.md'))).toBe(true);
    const reloaded = new MemoryStore(tmp);
    expect(reloaded.getLongTermSection('test')).toBe('persisted');
  });

  it('A-section-no-h2-bleed sanitizes ## in section bodies', () => {
    expect(sanitizeSectionBody('## Key Lessons\nbody')).toBe('### Key Lessons\nbody');
    store.addLongTermMemory('Crypto Security Tool Building', '## Key Lessons\nAlways test.');
    const curated = store.getLongTermMemory();
    expect(curated).toContain('## Crypto Security Tool Building');
    expect(curated).toContain('### Key Lessons');
    expect(curated.match(/^## Key Lessons/m)).toBeNull();
  });

  it('A-legacy-memory-not-written: updates knowledge.md only', () => {
    const legacyPath = path.join(tmp, 'MEMORY.md');
    fs.writeFileSync(legacyPath, '# legacy\n## Old\nstale\n', 'utf8');
    const before = fs.readFileSync(legacyPath, 'utf8');
    store.addLongTermMemory('fresh', 'new knowledge');
    store.addEntry({ id: 'obs_1', timestamp: new Date().toISOString(), type: 'insight', content: 'an insight' });
    expect(fs.readFileSync(legacyPath, 'utf8')).toBe(before);
    expect(fs.readFileSync(path.join(tmp, 'knowledge.md'), 'utf8')).toContain('new knowledge');
    // H24 — 观察写入 observations.json，不再进 knowledge.md
    expect(fs.readFileSync(path.join(tmp, 'observations.json'), 'utf8')).toContain('an insight');
    expect(fs.readFileSync(path.join(tmp, 'knowledge.md'), 'utf8')).not.toContain('an insight');
  });

  it('prunes empty observations on load', () => {
    const knowledgePath = path.join(tmp, 'knowledge.md');
    fs.writeFileSync(knowledgePath, [
      '# Knowledge',
      '',
      '## _observations',
      '### obs_empty',
      '<!-- type: fact -->',
      '',
      '',
      '### obs_ok',
      '<!-- type: insight -->',
      'real content',
      '',
    ].join('\n'), 'utf8');
    const reloaded = new MemoryStore(tmp);
    expect(reloaded.getEntries().map(e => e.id)).toEqual(['obs_ok']);
    expect(reloaded.getEntries()[0]!.type).toBe('insight');
  });

  it('curated reaching the budget stops new sections — never silently archived (H19)', () => {
    let refused: { ok: boolean; reason?: string } | null = null;
    for (let i = 0; i < 6; i++) {
      const r = store.addLongTermMemory(`section-${i}`, 'b'.repeat(2500));
      if (!r.ok) { refused = r; break; }
    }
    // 6 × ~2512 ≈ 15 000+ → the write that would cross the budget as a NEW section is refused.
    expect(refused).toBeTruthy();
    expect(store.getLongTermMemory().length).toBeLessThanOrEqual(MEMORY_MD_CURATED_MAX_CHARS + 2500);
    // No pointer stub ever appears: the old silent-archive behaviour is gone.
    expect(fs.readFileSync(path.join(tmp, 'knowledge.md'), 'utf8')).not.toContain('_[archived');
  });

  it('addLongTermMemory refuses a write that would exceed the HARD ceiling (fail-closed)', () => {
    let last: { ok: boolean; reason?: string } = { ok: true };
    for (let i = 0; i < 40; i++) {
      last = store.addLongTermMemory(`s-${i}`, 'c'.repeat(2500));
      if (!last.ok) break;
    }
    expect(last.ok).toBe(false);
    expect(last.reason).toMatch(/limit|ceiling|上限/i);
  });

  it('legacy over-limit curated content is REPORTED, never silently rewritten (H19)', () => {
    const file = path.join(tmp, 'knowledge.md');
    fs.writeFileSync(file, `## oversized\n${'a'.repeat(3500)}\n`, 'utf8');

    const before = fs.readFileSync(file, 'utf8');
    store.enforceMemoryBudgets();
    // Old behaviour: archived the body and left a stub. New: byte-for-byte untouched.
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(store.getLongTermSection('oversized') ?? '').toContain('a'.repeat(3500));
  });

  it('per-section limit still refuses an oversized section write', () => {
    const res = store.addLongTermMemory('huge', 'a'.repeat(3500));
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/limit|上限/i);
  });
});

// =============================================================================
// Episodic Memory: Conversation Sessions
// =============================================================================

describe('MemoryStore — Episodic: sessions', () => {
  let tmp: string;
  let store: MemoryStore;

  beforeEach(() => {
    tmp = makeTempDir();
    store = new MemoryStore(tmp);
  });
  afterEach(() => rmdir(tmp));

  it('createSession returns a valid session', () => {
    const session = store.createSession('agent-1');
    expect(session.id).toMatch(/^sess_/);
    expect(session.agentId).toBe('agent-1');
    expect(session.messages).toEqual([]);
  });

  it('getSession retrieves created session', () => {
    const session = store.createSession('agent-1');
    const retrieved = store.getSession(session.id);
    expect(retrieved).toBeDefined();
    expect(retrieved!.id).toBe(session.id);
  });

  it('getSession returns undefined for unknown ID', () => {
    expect(store.getSession('nonexistent')).toBeUndefined();
  });

  it('appendMessage adds to session', () => {
    const session = store.createSession('agent-1');
    store.appendMessage(session.id, { role: 'user', content: 'hello' });
    store.appendMessage(session.id, { role: 'assistant', content: 'hi there' });

    const messages = store.getRecentMessages(session.id, 10);
    expect(messages).toHaveLength(2);
    expect(messages[0].content).toBe('hello');
    expect(messages[1].content).toBe('hi there');
  });

  it('appendMessage throws for unknown session', () => {
    expect(() => store.appendMessage('bad-id', { role: 'user', content: 'x' })).toThrow();
  });

  it('getRecentMessages returns last N messages', () => {
    const session = store.createSession('agent-1');
    for (let i = 0; i < 20; i++) {
      store.appendMessage(session.id, { role: 'user', content: `msg ${i}` });
    }
    const recent = store.getRecentMessages(session.id, 5);
    expect(recent).toHaveLength(5);
    expect(recent[0].content).toBe('msg 15');
    expect(recent[4].content).toBe('msg 19');
  });

  it('listSessions filters by agentId', () => {
    store.createSession('agent-1');
    store.createSession('agent-1');
    store.createSession('agent-2');

    expect(store.listSessions('agent-1')).toHaveLength(2);
    expect(store.listSessions('agent-2')).toHaveLength(1);
    expect(store.listSessions()).toHaveLength(3);
  });

  it('getLatestSession returns most recent by lastActivityAt', async () => {
    const s1 = store.createSession('agent-1');
    store.appendMessage(s1.id, { role: 'user', content: 'first' });

    // Ensure different timestamp
    await new Promise(r => setTimeout(r, 5));

    const s2 = store.createSession('agent-1');
    store.appendMessage(s2.id, { role: 'user', content: 'second' });

    const latest = store.getLatestSession('agent-1');
    expect(latest!.id).toBe(s2.id);
  });

  it('getOrCreateSession returns existing or creates new', () => {
    const created = store.getOrCreateSession('agent-1', 'custom-id');
    expect(created.id).toBe('custom-id');

    const retrieved = store.getOrCreateSession('agent-1', 'custom-id');
    expect(retrieved.id).toBe('custom-id');
    expect(retrieved).toBe(created);
  });

  it('compactSession keeps last N messages and adds summary', () => {
    const session = store.createSession('agent-1');
    for (let i = 0; i < 30; i++) {
      store.appendMessage(session.id, { role: 'user', content: `message ${i}` });
    }

    const result = store.compactSession(session.id, 10);
    expect(result.flushedCount).toBe(20);
    expect(result.summary).toBeTruthy();

    // ContextOS: only the retained messages remain in the flow (exactly keepLast) —
    // the summary lives in the fixed-segment source, NOT as an extra flow message.
    const remaining = store.getRecentMessages(session.id, 100);
    expect(remaining.length).toBe(10);
    expect(remaining[0].content).toContain('message 20');
    const seg = store.serializeSummary(session.id);
    expect(seg).toMatch(/^\[CONTEXT SUMMARY\]/);
  });

  it('compactSession is no-op when below threshold', () => {
    const session = store.createSession('agent-1');
    store.appendMessage(session.id, { role: 'user', content: 'only one' });

    const result = store.compactSession(session.id, 10);
    expect(result.flushedCount).toBe(0);
    expect(result.summary).toBe('');
    // A valid no-op still reports found:true so callers can tell it apart from
    // "session missing" (see 刘利 P0 2026-09-30).
    expect(result.found).toBe(true);
    expect(result.remaining).toBe(1);
  });

  it('compactSession falls back to disk for a session evicted from the in-memory LRU (刘利 P0 regression)', () => {
    const session = store.createSession('agent-1');
    for (let i = 0; i < 30; i++) {
      store.appendMessage(session.id, { role: 'user', content: `message ${i}` });
    }
    // LRU: only the 20 most recent sessions stay in memory. Creating 25 more
    // forces `session` out of the in-memory map (eviction persists it to disk).
    for (let i = 0; i < 25; i++) {
      const filler = store.createSession('agent-1');
      store.appendMessage(filler.id, { role: 'user', content: `filler ${i}` });
    }

    // Before the fix this returned { flushedCount: 0, summary: '' } (a silent
    // no-op) because compactSession read ONLY the in-memory map. It must now
    // load the disk copy and really compact.
    const res = store.compactSession(session.id, 10);
    expect(res.found).toBe(true);
    expect(res.flushedCount).toBe(20);
    expect(res.remaining).toBe(10);
    expect(res.summary).toBeTruthy();
  });

  it('compactSession reports found:false for an unknown session (no false success)', () => {
    const res = store.compactSession('sess_does_not_exist', 10);
    expect(res.found).toBe(false);
    expect(res.flushedCount).toBe(0);
    expect(res.remaining).toBe(0);
    expect(res.summary).toBe('');
  });

  it('sessions persist to disk and reload', async () => {
    const session = store.createSession('agent-1');
    store.appendMessage(session.id, { role: 'user', content: 'persisted msg' });

    // Debounced save has 1000ms delay
    await new Promise(r => setTimeout(r, 1200));

    const reloaded = new MemoryStore(tmp);
    const restored = reloaded.getSession(session.id);
    expect(restored).toBeDefined();
    expect(restored!.messages).toHaveLength(1);
    expect(restored!.messages[0].content).toBe('persisted msg');
  });

  // ─── Lazy bulk preload (boot-path perf, 2026-12-23) ──────────────────────
  // The constructor used to run loadSessionsFromDisk() eagerly: boot restores
  // 97 agents, each paying readdir + stat over its whole sessions dir (one agent
  // had 4388 session files) BEFORE the API could listen — measured ≈3s of the
  // startup. The bulk preload is now lazy: the constructor touches no session
  // bytes, and the first bulk read (listSessions and its derivatives) pays once.

  it('constructor does not read the sessions directory; the first bulk read preloads exactly once', () => {
    const s1 = store.createSession('agent-1');
    store.appendMessage(s1.id, { role: 'user', content: 'seed' });
    store.flushSession(s1.id);

    // Count the bulk preload itself (binding-independent: vi.spyOn on the `fs`
    // default import does not intercept store.ts's named imports of node:fs).
    let dirReads = 0;
    const proto = MemoryStore.prototype as unknown as { loadSessionsFromDisk: () => void };
    const orig = proto.loadSessionsFromDisk;
    proto.loadSessionsFromDisk = function (this: unknown) { dirReads++; return orig.call(this); };
    try {
      const fresh = new MemoryStore(tmp);
      expect(dirReads).toBe(0); // constructor: no session bytes
      expect(fresh.listSessions('agent-1')).toHaveLength(1);
      expect(dirReads).toBe(1); // first bulk read preloads…
      expect(fresh.listSessions('agent-1')).toHaveLength(1);
      expect(dirReads).toBe(1); // …exactly once
    } finally {
      proto.loadSessionsFromDisk = orig;
    }
  });

  it('a fresh store lazily preloads for listSessions / getLatestMainSession (restart resume path)', async () => {
    const s1 = store.createSession('agent-1');
    store.appendMessage(s1.id, { role: 'user', content: 'first' });
    store.flushSession(s1.id);

    const reloaded = new MemoryStore(tmp);
    // Distinct lastActivityAt (ms resolution — a 5ms gap, same trick as the
    // getLatestSession test above) so "latest" is unambiguous.
    await new Promise(r => setTimeout(r, 5));
    const s2 = reloaded.createSession('agent-1');
    reloaded.appendMessage(s2.id, { role: 'user', content: 'second' });
    reloaded.flushSession(s2.id);

    // No getSession first — the bulk read itself must preload from disk.
    // This is the path agent.start() takes to resume the main session.
    const all = reloaded.listSessions('agent-1');
    expect(all).toHaveLength(2);
    const latest = reloaded.getLatestMainSession('agent-1');
    expect(latest!.id).toBe(s2.id);
  });

  it('lazy preload does not clobber a session mutated in memory before the first bulk read', () => {
    const s1 = store.createSession('agent-1');
    store.appendMessage(s1.id, { role: 'user', content: 'on disk' });
    store.flushSession(s1.id); // disk now holds exactly 1 message

    const reloaded = new MemoryStore(tmp);
    reloaded.getSession(s1.id); // lazy-loads into the warm map
    reloaded.appendMessage(s1.id, { role: 'assistant', content: 'in memory only' }); // debounce pending

    const listed = reloaded.listSessions('agent-1'); // triggers the preload
    expect(listed).toHaveLength(1);
    // The in-memory (newer) version must win over the stale disk copy.
    expect(listed[0].messages).toHaveLength(2);
  });

  it('appendMessage lazily loads a session that exists only on disk', () => {
    const s1 = store.createSession('agent-1');
    store.appendMessage(s1.id, { role: 'user', content: 'persisted' });
    store.flushSession(s1.id);

    const reloaded = new MemoryStore(tmp);
    // The session is NOT in memory (no preload, no getSession yet).
    reloaded.appendMessage(s1.id, { role: 'assistant', content: 'appended after restart' });
    const messages = reloaded.getRecentMessages(s1.id, 10);
    expect(messages).toHaveLength(2);
    expect(messages[1].content).toBe('appended after restart');
  });
});

// =============================================================================
// Audit Trail (daily-logs)
// =============================================================================

describe('MemoryStore — Audit trail: daily-logs', () => {
  let tmp: string;
  let store: MemoryStore;

  beforeEach(() => {
    tmp = makeTempDir();
    store = new MemoryStore(tmp);
  });
  afterEach(() => rmdir(tmp));

  it('writeDailyLog appends to date-named file', () => {
    store.writeDailyLog('agent-1', 'Did some work today.');
    const log = store.getDailyLog();
    expect(log).toContain('agent-1');
    expect(log).toContain('Did some work today.');
  });

  it('writeDailyLog is append-only', () => {
    store.writeDailyLog('agent-1', 'First entry.');
    store.writeDailyLog('agent-1', 'Second entry.');
    const log = store.getDailyLog();
    expect(log).toContain('First entry.');
    expect(log).toContain('Second entry.');
  });

  it('getRecentDailyLogs aggregates recent daily log content', () => {
    store.writeDailyLog('agent-1', 'Day 0 work');
    store.writeDailyLog('agent-1', 'Day 1 work');
    const logs = store.getRecentDailyLogs(2);
    expect(logs).toContain('Day 0 work');
    expect(logs).toContain('Day 1 work');
  });

  it('buildHeuristicSummary extracts user and assistant lines', () => {
    const summary = store.buildHeuristicSummary([
      { role: 'system', content: 'ignored' },
      { role: 'user', content: 'What is TypeScript?' },
      { role: 'assistant', content: 'A typed superset of JavaScript.' },
      { role: 'tool', content: 'search results here' },
    ]);
    // Anchor-aware summary keeps the latest user intent + last assistant + tool anchors.
    expect(summary).toContain('Latest user intent: What is TypeScript?');
    expect(summary).toContain('Last assistant: A typed superset of JavaScript.');
    expect(summary).toContain('Tool');
    expect(summary).not.toContain('ignored');
  });

  it('buildHeuristicSummary preserves tool-result head+tail anchors', () => {
    const big = 'x'.repeat(500);
    const summary = store.buildHeuristicSummary([
      { role: 'user', content: 'refactor the parser' },
      { role: 'tool', content: `file_write: ${big} SIGNATURE_TAIL` },
    ]);
    expect(summary).toContain('Latest user intent: refactor the parser');
    expect(summary).toContain('SIGNATURE_TAIL'); // tail anchor preserved beyond head cap
  });

  it('compactSessionOnDemand collapses stale history to an anchor summary', () => {
    const session = store.createSession('agent-1');
    // Put the user intent early so it lands in the flushed (older) portion.
    store.appendMessage(session.id, { role: 'user', content: 'final goal: ship the build' });
    for (let i = 0; i < 60; i++) {
      store.appendMessage(session.id, { role: i % 2 ? 'assistant' : 'tool', content: `step ${i} data` });
    }
    const res = store.compactSessionOnDemand(session.id, 10);
    expect(res.flushedCount).toBeGreaterThan(0);
    // ContextOS: the summary now lives in the durable fixed-segment source
    // (serializeSummary → [CONTEXT SUMMARY]), NOT as a fake message in the flow.
    const remaining = store.getRecentMessages(session.id, 100);
    expect(remaining.some(m => String(m.content).includes('Conversation history summary'))).toBe(false);
    const seg = store.serializeSummary(session.id);
    expect(seg).toContain('[CONTEXT SUMMARY]');
    expect(res.summary).toContain('Latest user intent: final goal: ship the build');
    expect(seg).toContain('Latest user intent: final goal: ship the build');
  });

  it('compact archives paged-out history instead of dropping it (ContextOS stage A)', () => {
    const session = store.createSession('agent-1');
    store.appendMessage(session.id, { role: 'user', content: 'secret payload: keep me' });
    for (let i = 0; i < 30; i++) {
      store.appendMessage(session.id, { role: 'tool', content: `noise ${i}` });
    }
    store.compactSessionOnDemand(session.id, 5);
    // The paged-out messages must survive in the external store as fragments.
    // H16: fragments live in their OWN pool — query them by type. A bare
    // `getEntries()` returns the agent's observation entries (which never contain
    // fragments any more), so it must NOT be used to find them.
    const allFragments = store.getEntries('conversation_fragment');
    const frag = allFragments.find((e) => (e.metadata as Record<string, unknown>)?.sessionId === session.id);
    expect(frag).toBeDefined();
    expect(frag!.content).toContain('secret payload: keep me');
    expect(frag!.metadata).toMatchObject({ pagedOutCount: expect.any(Number) });
  });

  it('summarizeAndTruncate compacts and returns retained messages', () => {
    const session = store.createSession('agent-1');
    for (let i = 0; i < 25; i++) {
      store.appendMessage(session.id, { role: 'user', content: `msg ${i}` });
    }
    const messages = store.summarizeAndTruncate(session.id, 5);
    expect(messages.length).toBeGreaterThan(0);
    // The retained messages are returned verbatim (no fake summary message in flow),
    // and the summary anchor lives in the fixed-segment source instead.
    expect(messages[0].content).toContain('msg 20');
    expect(store.serializeSummary(session.id)).toMatch(/^\[CONTEXT SUMMARY\]/);
  });

  it('checkAndCompact does not drop turns at moderate message counts', () => {
    const session = store.createSession('agent-1');
    for (let i = 0; i < 62; i++) {
      store.appendMessage(session.id, { role: 'user', content: `msg ${i}` });
    }
    // Storage compact is a high-volume safety net only — keep full transcript.
    const remaining = store.getRecentMessages(session.id, 100);
    expect(remaining.length).toBe(62);
    expect(String(remaining[0]?.content ?? '')).not.toContain('summary');
  });
});
