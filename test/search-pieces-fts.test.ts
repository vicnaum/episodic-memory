import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  START_CHARS,
  PIECE_CHARS,
  PIECE_OVERLAP_CHARS,
  exchangeText,
  continuationPieces,
  splitIntoParts,
  packParts,
} from '../src/pieces.js';
import { ftsQuery } from '../src/search-index.js';
import { fuseRankings, searchConversations } from '../src/search.js';
import { initDatabase, insertExchange, deleteExchange } from '../src/db.js';
import {
  EMBEDDING_VERSION,
  START_ONLY_EMBEDDING_VERSION,
  runMigrationBatch,
  countStale,
} from '../src/embedding-migration.js';
import { indexUnprocessed } from '../src/indexer.js';
import { ConversationExchange } from '../src/types.js';
import { suppressConsole } from './test-utils.js';

const vec = (x: number) => new Array(384).fill(x);

/** Paragraphs of filler about one topic, long enough to push later text past the start piece. */
function filler(chars: number): string {
  const paragraph = 'We reviewed the pasta recipe again: salt the water well, cook the spaghetti until al dente, ' +
    'keep a cup of the starchy water, and toss everything in the pan with butter and grated cheese.';
  const out: string[] = [];
  while (out.join('\n\n').length < chars) out.push(paragraph);
  return out.join('\n\n');
}

describe('continuation pieces', () => {
  it('gives no pieces to text that fits in the start piece', () => {
    expect(continuationPieces('short')).toEqual([]);
    expect(continuationPieces('x'.repeat(START_CHARS))).toEqual([]);
  });

  it('covers the rest of a long text in pieces of at most PIECE_CHARS, ending with its last words', () => {
    const text = filler(9000) + '\n\nThe final remark is about lighthouses.';
    const pieces = continuationPieces(text);
    expect(pieces.length).toBeGreaterThan(3);
    for (const piece of pieces) expect(piece.length).toBeLessThanOrEqual(PIECE_CHARS);
    expect(pieces[pieces.length - 1]).toContain('The final remark is about lighthouses.');
  });

  it('starts inside the start piece, so the cut is overlapped, and does not start mid-word', () => {
    // Unique words, so the position of the piece's opening in the text is unambiguous.
    const text = Array.from({ length: 1500 }, (_, i) => `word${i}`).join(' ');
    const first = continuationPieces(text)[0];
    const at = text.indexOf(first.slice(0, 60));
    expect(at).toBeGreaterThan(START_CHARS - PIECE_OVERLAP_CHARS - 1);
    expect(at).toBeLessThan(START_CHARS);
    expect(/\s/.test(text[at - 1])).toBe(true);
  });

  it('repeats the end of each piece at the start of the next', () => {
    const parts = Array.from({ length: 30 }, (_, i) => `Paragraph ${i} ` + 'word '.repeat(30));
    const pieces = packParts(parts, 600, 200);
    for (let i = 1; i < pieces.length; i++) {
      const lastPartOfPrevious = pieces[i - 1].split('\n\n').pop()!;
      expect(pieces[i].startsWith(lastPartOfPrevious)).toBe(true);
    }
  });

  it('splits by paragraph, then line, then sentence, then hard cut', () => {
    const parts = splitIntoParts(`short para\n\n${'a'.repeat(50)}. ${'b'.repeat(50)}.\n\n${'c'.repeat(250)}`, 100);
    expect(parts).toEqual(['short para', `${'a'.repeat(50)}.`, `${'b'.repeat(50)}.`, 'c'.repeat(100), 'c'.repeat(100), 'c'.repeat(50)]);
  });
});

describe('keyword query and rank fusion', () => {
  it('turns free text into quoted words joined by OR, defusing FTS5 syntax', () => {
    expect(ftsQuery('Fix the "askpass" AND NOT dialog* (column:x) -y')).toBe(
      '"fix" OR "the" OR "askpass" OR "and" OR "not" OR "dialog" OR "column"'
    );
    expect(ftsQuery('a ! ?')).toBeNull();
  });

  it('ranks an item found by both lists above items found by one', () => {
    expect(fuseRankings([['a', 'b', 'c'], ['d', 'c', 'e']])[0]).toBe('c');
  });
});

describe('search index bookkeeping', () => {
  let testDir: string;
  let restoreConsole: () => void;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'em-pieces-test-'));
    process.env.TEST_DB_PATH = join(testDir, 'test.db');
    process.env.EPISODIC_MEMORY_CONFIG_DIR = testDir;
    restoreConsole = suppressConsole();
  });

  afterEach(() => {
    restoreConsole();
    delete process.env.TEST_DB_PATH;
    delete process.env.EPISODIC_MEMORY_CONFIG_DIR;
    try { rmSync(testDir, { recursive: true, force: true }); } catch {}
  });

  function exchange(id: string, assistantMessage: string): ConversationExchange {
    return {
      id, project: 'p', timestamp: '2026-01-01T00:00:00Z', userMessage: `question ${id}`, assistantMessage,
      archivePath: `/archive/${id}.jsonl`, lineStart: 1, lineEnd: 2,
    };
  }

  const count = (db: any, sql: string, ...args: unknown[]) => (db.prepare(sql).get(...args) as { c: number }).c;

  it('stores continuation pieces and a keyword entry, replaces them on re-insert, removes them on delete', () => {
    const db = initDatabase();
    insertExchange(db, exchange('long', filler(5000)), [vec(0.1), vec(0.2), vec(0.3)]);
    expect(count(db, 'SELECT COUNT(*) c FROM exchange_pieces WHERE exchange_id = ?', 'long')).toBe(2);
    expect(count(db, 'SELECT COUNT(*) c FROM vec_pieces')).toBe(2);
    expect(count(db, `SELECT COUNT(*) c FROM exchanges_fts WHERE exchanges_fts MATCH '"spaghetti"'`)).toBe(1);

    insertExchange(db, exchange('long', 'now it is short'), [vec(0.1)]);
    expect(count(db, 'SELECT COUNT(*) c FROM vec_pieces')).toBe(0);
    expect(count(db, `SELECT COUNT(*) c FROM exchanges_fts WHERE exchanges_fts MATCH '"spaghetti"'`)).toBe(0);
    expect(count(db, `SELECT COUNT(*) c FROM exchanges_fts WHERE exchanges_fts MATCH '"short"'`)).toBe(1);

    deleteExchange(db, 'long');
    expect(count(db, 'SELECT COUNT(*) c FROM exchange_search_keys')).toBe(0);
    expect(count(db, `SELECT COUNT(*) c FROM exchanges_fts WHERE exchanges_fts MATCH '"short"'`)).toBe(0);
    expect(count(db, 'SELECT COUNT(*) c FROM vec_exchanges')).toBe(0);
    db.close();
  });

  it('stamps a long exchange stored with its start vector only as START_ONLY, so the migration adds its pieces', () => {
    const db = initDatabase();
    insertExchange(db, exchange('long', filler(5000)), vec(0.1));
    insertExchange(db, exchange('short', 'brief'), vec(0.1));
    const version = (id: string) => (db.prepare('SELECT embedding_version v FROM exchanges WHERE id = ?').get(id) as { v: number }).v;
    expect(version('long')).toBe(START_ONLY_EMBEDDING_VERSION);
    expect(version('short')).toBe(EMBEDDING_VERSION);
    db.close();
  });

  it('migrates version-1 rows: pieces for long ones only, start vectors kept, keyword index backfilled for all', async () => {
    const db = initDatabase();
    const insertRaw = db.prepare(`INSERT INTO exchanges (id, project, timestamp, user_message, assistant_message, archive_path, line_start, line_end, embedding_version)
      VALUES (?, 'p', '2026-01-01T00:00:00Z', ?, ?, '/x.jsonl', 1, 2, ?)`);
    const longText = filler(6000) + '\n\nzyxquorbal appears only here.';
    insertRaw.run('long', 'q long', longText, 1);
    insertRaw.run('short', 'q short', 'a brief answer about kayaks', 1);
    insertRaw.run('legacy', 'q legacy', 'an old answer about canoes', 0);
    expect(countStale(db)).toBe(3);

    const embedded: string[] = [];
    const embedPiece = async (text: string) => { embedded.push(text); return vec(0.5); };
    const done = await runMigrationBatch(db, testDir, 10, embedPiece);
    expect(done).toBe(3);
    expect(countStale(db)).toBe(0);

    const expectedPieces = continuationPieces(exchangeText('q long', longText)).length;
    expect(count(db, 'SELECT COUNT(*) c FROM exchange_pieces WHERE exchange_id = ?', 'long')).toBe(expectedPieces);
    expect(count(db, 'SELECT COUNT(*) c FROM exchange_pieces WHERE exchange_id IN (?, ?)', 'short', 'legacy')).toBe(0);
    // Long row: only its continuation pieces were embedded. Legacy row: a new start vector. Short row: nothing.
    expect(embedded.length).toBe(expectedPieces + 1);
    expect(embedded.some(t => t.includes('canoes'))).toBe(true);
    expect(embedded.some(t => t.includes('kayaks'))).toBe(false);
    expect(count(db, `SELECT COUNT(*) c FROM exchanges_fts WHERE exchanges_fts MATCH '"zyxquorbal"'`)).toBe(1);
    expect(count(db, 'SELECT COUNT(*) c FROM exchange_search_keys')).toBe(3);
    db.close();
  });
});

describe('search over continuation pieces and keywords (real encoder)', () => {
  let testDir: string;
  let projectsDir: string;
  let restoreConsole: () => void;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'em-pieces-search-'));
    projectsDir = join(testDir, 'projects');
    mkdirSync(join(projectsDir, 'proj'), { recursive: true });
    mkdirSync(join(testDir, 'config'), { recursive: true });
    process.env.TEST_PROJECTS_DIR = projectsDir;
    process.env.TEST_ARCHIVE_DIR = join(testDir, 'archive');
    process.env.EPISODIC_MEMORY_CONFIG_DIR = join(testDir, 'config');
    process.env.TEST_DB_PATH = join(testDir, 'test.db');
    restoreConsole = suppressConsole();
  });

  afterEach(() => {
    restoreConsole();
    delete process.env.TEST_PROJECTS_DIR;
    delete process.env.TEST_ARCHIVE_DIR;
    delete process.env.EPISODIC_MEMORY_CONFIG_DIR;
    delete process.env.TEST_DB_PATH;
    try { rmSync(testDir, { recursive: true, force: true }); } catch {}
  });

  function session(sessionId: string, userText: string, assistantText: string, day: number): string {
    const ts = new Date(2026, 0, day).toISOString();
    const base = { userType: 'external', cwd: '/test/project', sessionId, version: '2.0.9', gitBranch: 'main', timestamp: ts, isSidechain: false };
    return JSON.stringify({ ...base, parentUuid: null, type: 'user', message: { role: 'user', content: userText }, uuid: `u-${sessionId}` }) + '\n' +
      JSON.stringify({ ...base, parentUuid: `u-${sessionId}`, type: 'assistant', uuid: `a-${sessionId}`,
        message: { model: 'claude-sonnet-4-5', role: 'assistant', content: [{ type: 'text', text: assistantText }] } }) + '\n';
  }

  it('finds an exchange by what was said after the first 2000 characters', async () => {
    const tail = 'Separately, we settled how the lighthouse keeper logs shipwreck salvage: every recovered item goes into ' +
      'the salvage ledger with the tide height, the wreck name and the keeper who found it, and the ledger is sealed ' +
      'each night. Zyxquorbal is the code word for the ledger.';
    const dir = join(projectsDir, 'proj');
    writeFileSync(join(dir, 'long.jsonl'), session('s-long', 'How do I cook pasta for six people?', filler(2600) + '\n\n' + tail, 1));
    writeFileSync(join(dir, 'a.jsonl'), session('s-a', 'Set up TLS certificates on the Kubernetes ingress', 'Use cert-manager with a ClusterIssuer and annotate the ingress.', 2));
    writeFileSync(join(dir, 'b.jsonl'), session('s-b', 'Why is my Postgres query slow?', 'Add an index on the join column and check the plan with EXPLAIN ANALYZE.', 3));
    await indexUnprocessed(1, true);

    const db = initDatabase();
    const pieces = (db.prepare('SELECT COUNT(*) c FROM exchange_pieces').get() as { c: number }).c;
    db.close();
    expect(pieces).toBeGreaterThan(0);

    // Measured with bge-small q8: the query scores 0.39 against the long
    // exchange's start vector (below the unrelated TLS exchange at 0.45, so a
    // start-only index ranks it last) and 0.63 against its continuation piece.
    const query = 'lighthouse keeper salvage ledger for shipwrecks';
    for (const mode of ['vector', 'both'] as const) {
      const results = await searchConversations(query, { mode, limit: 3 });
      expect(results[0].exchange.archivePath).toContain('long');
      expect(results[0].similarity!).toBeGreaterThan(0.5);
    }

    const byKeyword = await searchConversations('zyxquorbal', { mode: 'both', limit: 3 });
    expect(byKeyword[0].exchange.archivePath).toContain('long');

    // FTS5 operators in user input must not break the query.
    await expect(searchConversations('ledger AND "salvage NOT (tide*) column:x -y', { mode: 'both', limit: 3 })).resolves.toBeDefined();
  }, 120000);
});
