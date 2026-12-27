import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import fs from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// The last "@number" of a text decides its distance to the query "@0".
const vector = (text: string) => {
  const angle = Number([...text.matchAll(/@(\d+)/g)].pop()?.[1] ?? 90) / 100;
  return [Math.cos(angle), Math.sin(angle), ...new Array(382).fill(0)];
};
const embedded: string[] = [];
vi.mock('../src/embeddings.js', () => ({
  initEmbeddings: async () => {},
  generateQueryEmbedding: async (text: string) => vector(text),
}));

import { initDatabase, insertExchange, deleteExchange } from '../src/db.js';
import { countStale, hasPiecesPerExchange, MARK_COPIES, runMigrationBatch, upgradeSearchIndex } from '../src/embedding-migration.js';
import { keywordsComplete, searchIndexOn } from '../src/search-index.js';
import { isIdentifier, searchConversations } from '../src/search.js';
import { embedExchange } from '../src/index-file.js';
import { continuationPieces, exchangeText } from '../src/pieces.js';
import { compactDatabase } from '../src/compact.js';

let dir: string;
let db: Database.Database;
beforeEach(() => {
  dir = fs.mkdtempSync(join(tmpdir(), 'em-pieces-copies-'));
  process.env.EPISODIC_MEMORY_DB_PATH = join(dir, 'db.sqlite');
  db = initDatabase();
  embedded.length = 0;
});
afterEach(() => {
  db.close();
  delete process.env.EPISODIC_MEMORY_DB_PATH;
  fs.rmSync(dir, { recursive: true, force: true });
});

const embedPiece = async (text: string) => { embedded.push(text); return vector(text); };
const embed: any = async (user: string, assistant: string, names: string[] | undefined, startOnly: boolean) => {
  const text = exchangeText(user, assistant, names);
  const start = await embedPiece(text.slice(0, 2000));
  return startOnly ? start : [start, ...await Promise.all(continuationPieces(text).map(embedPiece))];
};
/** An answer that says `end` only after the start piece. */
const long = (end: string, chars = 2500) => 'filler '.repeat(chars / 7) + '\n\n' + end;
const exchange = (id: string, assistantMessage: string, more = {}) => ({ id, project: 'p', timestamp: '2026-01-01T00:00:00Z',
  userMessage: 'question', assistantMessage, archivePath: join(dir, id + '.jsonl'), lineStart: 1, lineEnd: 2, ...more }) as any;
async function add(id: string, assistantMessage: string, more = {}) {
  const { exchange: e, vectors, names } = await embedExchange(db, exchange(id, assistantMessage, more), embed);
  insertExchange(db, e, vectors, names);
}
const count = (sql: string) => db.prepare(sql).pluck().get() as number;
const pieces = () => count('SELECT count(*) FROM vec_text_pieces');
const words = (word: string) => count(`SELECT count(*) FROM texts_fts WHERE texts_fts MATCH '"${word}"'`);
const versions = () => db.prepare('SELECT embedding_version FROM exchanges ORDER BY id').pluck().all();
const ids = async (query: string, options = {}) => (await searchConversations(query, options)).map(r => r.exchange.id);

/** The database as the version before pieces left it. */
function makeOld() {
  db.exec(`DROP TABLE search_state; DROP TABLE search_texts; DROP TABLE text_pieces; DROP TABLE vec_text_pieces;
    DROP TABLE texts_fts; DROP INDEX idx_embedding_version; UPDATE exchanges SET embedding_version = 1`);
}
const schema = () => db.prepare("SELECT group_concat(sql) FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").pluck().get();

it('embeds and stores the pieces of a text once, and drops them with its last copy', async () => {
  const text = long('zebra @1');
  await add('a', text);
  const once = [embedded.length, pieces()];
  expect(once[1]).toBeGreaterThan(0);
  await add('b', text);
  expect([embedded.length, pieces()]).toEqual([once[0] + 1, once[1]]);   // only the start vector of the copy
  expect([versions(), words('zebra')]).toEqual([[2, 2], 1]);
  const [hit, ...rest] = await searchConversations('zebra @0', { mode: 'vector' });
  expect([hit.copies, rest.length]).toEqual([1, 0]);
  expect(hit.similarity).toBeGreaterThan(0.99);
  deleteExchange(db, 'a');
  expect([pieces(), words('zebra')]).toEqual([once[1], 1]);
  insertExchange(db, exchange('b', 'something else'), vector('@5'));      // the same exchange with a new text
  expect([pieces(), words('zebra'), words('something')]).toEqual([0, 0, 1]);
});

it.each(['vector', 'both'] as const)('fills the limit with different texts although one text has most near pieces (%s)', async mode => {
  await add('big', long(Array.from({ length: 90 }, () => 'x'.repeat(1700) + ' @1').join('\n\n')));
  for (let i = 2; i < 6; i++) await add('other' + i, long(`topic @${i}`));
  expect(await ids('topic @0', { mode, limit: 4 })).toHaveLength(4);
  expect(await ids('@0', { mode: 'vector', limit: 4 })).toEqual(['big', 'other2', 'other3', 'other4']);
});

it('finds a late match behind more than 4096 nearer pieces that are filtered out or of few texts', async () => {
  const near = exchange('near', long('near @1'), { project: 'other' });
  insertExchange(db, near, [vector('@90'), ...Array.from({ length: 4100 }, () => vector('@1'))]);
  await add('wanted', long('far @50'), { project: 'mine' });
  const some = db.transaction(() => { for (let i = 0; i < 1100; i++) insertExchange(db, exchange('s' + i, 'short ' + i, { project: 'mine' }), vector('@99')); });
  expect(await ids('@0', { mode: 'vector', limit: 1, project: 'mine' })).toEqual(['wanted']);
  some();   // now too many rows for measuring each of them directly
  expect(await ids('@0', { mode: 'vector', limit: 1, project: 'mine' })).toEqual(['wanted']);
  expect((await ids('@0', { mode: 'vector', limit: 2 }))).toEqual(['near', 'wanted']);
});

it('shows a text once in the keyword list too, behind any number of copies and other projects', async () => {
  db.transaction(() => {
    for (let i = 0; i < 300; i++) insertExchange(db, exchange('c' + i, 'walrus walrus', { project: 'other' }), vector('@80'));
  })();
  await add('one', 'a walrus in a longer sentence @85');
  await add('two', 'another walrus, in a sentence that is longer still @86');
  const all = await searchConversations('walrus', { limit: 3 });
  expect(all.map(r => r.copies).sort()).toEqual([0, 0, 299]);
  expect((await ids('walrus', { limit: 2, project: 'p' })).sort()).toEqual(['one', 'two']);
});

it('leaves an older database alone when it is opened, searched and synced', async () => {
  await add('a', long('zebra @1'));
  await add('b', 'short walrus @3');
  makeOld();
  const before = schema();
  db.close();
  db = initDatabase();
  expect([searchIndexOn(db), countStale(db)]).toEqual([false, 0]);
  expect(await ids('walrus', { limit: 5 })).toContain('b');
  await add('c', long('giraffe @2'));
  expect(await runMigrationBatch(db, dir, 100, embedPiece)).toBe(0);
  expect([schema(), versions()]).toEqual([before, [1, 1, 1]]);
  expect(await ids('giraffe', { mode: 'both' })).toContain('c');
});

it('switches on by hand, goes on after an interruption and repairs what an older process stored meanwhile', async () => {
  const text = long('zebra @1', 6000);
  for (const id of ['a', 'b']) await add(id, text);
  await add('c', long('giraffe @2'));
  await add('d', 'short walrus @3');
  makeOld();
  db.exec("UPDATE exchanges SET text_hash = NULL WHERE id = 'c'");
  embedded.length = 0;

  let calls = 0;
  await expect(upgradeSearchIndex(db, dir, async () => { throw new Error('stopped'); })).rejects.toThrow('stopped');
  expect(keywordsComplete(db)).toBe(false);
  expect(await ids('walrus', { limit: 5 })).toContain('d');             // still by exact text
  expect(await upgradeSearchIndex(db, dir)).toBe(true);
  expect([words('zebra'), words('giraffe'), words('walrus'), embedded.length]).toEqual([1, 1, 1, 0]);

  await expect(runMigrationBatch(db, dir, 1e9, embedPiece, async () => { if (++calls > 7) throw new Error('stopped'); }))
    .rejects.toThrow('stopped');
  expect(countStale(db)).toBeGreaterThan(0);
  await runMigrationBatch(db, dir, 1e9, embedPiece);
  expect(versions()).toEqual([2, 2, 2, 2]);
  const expected = continuationPieces(exchangeText('question', text)).length;
  expect(pieces()).toBe(expected + continuationPieces(exchangeText('question', long('giraffe @2'))).length);
  expect(await ids('@0', { mode: 'vector', limit: 1 })).not.toEqual(['c']);

  // An older version knows nothing of the new tables: it replaces the row and its start vector only.
  db.prepare("UPDATE exchanges SET assistant_message = 'okapi', text_hash = 'x', embedding_version = 1 WHERE id = 'c'").run();
  expect(await ids('okapi', { mode: 'text' })).toEqual(['c']);
  expect(await ids('giraffe @2', { mode: 'vector', limit: 9 })).toHaveLength(3);  // no hit of the old text
  await runMigrationBatch(db, dir, 100, embedPiece);
  expect(words('okapi')).toBe(1);
});

it('does not store pieces for an exchange that changed while they were computed', async () => {
  await add('a', long('zebra @1'));
  makeOld();
  await upgradeSearchIndex(db, dir);
  let changed = false;
  await runMigrationBatch(db, dir, 100, async text => {
    if (!changed) { changed = true; insertExchange(db, exchange('a', 'now short'), vector('@5')); }
    return vector(text);
  });
  expect([pieces(), words('zebra'), words('short'), versions()]).toEqual([0, 0, 1, [2]]);
});

it('takes over the pieces of the earlier form without computing them again', async () => {
  const text = long('zebra @1');
  for (const id of ['a', 'b']) await add(id, text);
  await add('changed', long('giraffe @2'));
  const vectors = db.prepare('SELECT embedding FROM vec_text_pieces ORDER BY rowid').pluck().all() as Buffer[];
  const n = continuationPieces(exchangeText('question', text)).length;
  makeOld();
  db.exec(`CREATE TABLE exchange_pieces (piece_id INTEGER PRIMARY KEY, exchange_id TEXT NOT NULL, piece_index INTEGER NOT NULL);
    CREATE VIRTUAL TABLE vec_pieces USING vec0(embedding FLOAT[384]);
    CREATE TABLE exchange_search_keys (key INTEGER PRIMARY KEY, exchange_id TEXT NOT NULL UNIQUE);
    CREATE VIRTUAL TABLE exchanges_fts USING fts5(body, content = '', contentless_delete = 1);
    UPDATE exchanges SET embedding_version = 2 WHERE id <> 'changed'`);
  for (const id of ['a', 'b', 'changed']) for (let i = 0; i < n; i++) {
    const { lastInsertRowid } = db.prepare('INSERT INTO exchange_pieces (exchange_id, piece_index) VALUES (?, ?)').run(id, i + 1);
    db.prepare('INSERT INTO vec_pieces (rowid, embedding) VALUES (?, ?)').run(BigInt(lastInsertRowid), vectors[i]);
  }
  embedded.length = 0;
  await upgradeSearchIndex(db, dir);
  expect([hasPiecesPerExchange(db), embedded.length, pieces(), countStale(db)]).toEqual([false, 0, n, 1]);
  expect(db.prepare('SELECT embedding FROM vec_text_pieces ORDER BY rowid').pluck().all()).toEqual(vectors.slice(0, n));
  expect(db.prepare("SELECT count(*) FROM sqlite_master WHERE name LIKE '%exchange_search_keys%' OR name LIKE 'exchanges_fts%' OR name LIKE 'vec_pieces%'").pluck().get()).toBe(0);
});

it('compact packs the piece vectors, drops texts nobody has and keeps every result', async () => {
  for (let i = 1; i < 5; i++) await add('e' + i, long(`topic${i} @${i}`));
  await add('gone', long('topic9 @9'));
  db.exec("UPDATE exchanges SET text_hash = 'other', assistant_message = 'other' WHERE id = 'gone'");   // by an older version
  const store = db.prepare('INSERT INTO vec_text_pieces (rowid, embedding) VALUES (?, ?)');
  const junk = Buffer.from(new Float32Array(vector('@99')).buffer);
  db.transaction(() => { for (let i = 0; i < 3000; i++) store.run(BigInt(10000 + i), junk); })();
  db.prepare('DELETE FROM vec_text_pieces WHERE rowid >= 10000 AND rowid % 500 <> 0').run();
  const search = () => ids('topic2 @0', { limit: 4 });
  const before = await search();
  expect(count('SELECT count(*) FROM vec_text_pieces_chunks')).toBeGreaterThan(1);
  db.close();
  compactDatabase();
  db = initDatabase();
  expect(count('SELECT count(*) FROM vec_text_pieces_chunks')).toBe(1);
  expect([words('topic9'), words('topic2')]).toEqual([0, 1]);
  expect(await search()).toEqual(before);
});

it('completes what a process with the earlier form still stores after its tables were taken over', async () => {
  await add('a', long('zebra @1'));
  const n = pieces();
  // It makes its empty tables again, knows no hash, and calls everything complete - also a long one it failed to store fully.
  db.exec(`CREATE TABLE exchange_pieces (piece_id INTEGER PRIMARY KEY, exchange_id TEXT NOT NULL, piece_index INTEGER NOT NULL);
    CREATE VIRTUAL TABLE vec_pieces USING vec0(embedding FLOAT[384])`);
  await add('short', 'walrus @3');
  await add('long', long('giraffe @2'));
  db.exec(`DELETE FROM vec_text_pieces WHERE rowid > ${n};
    DELETE FROM text_pieces WHERE text_key IN (SELECT key FROM search_texts WHERE text_hash = (SELECT text_hash FROM exchanges WHERE id = 'long'));
    DELETE FROM texts_fts WHERE rowid IN (SELECT key FROM search_texts WHERE text_hash IN (SELECT text_hash FROM exchanges WHERE id <> 'a'));
    DELETE FROM search_texts WHERE text_hash IN (SELECT text_hash FROM exchanges WHERE id <> 'a');
    UPDATE exchanges SET text_hash = NULL, embedding_version = 2 WHERE id <> 'a'`);
  embedded.length = 0;
  await upgradeSearchIndex(db, dir);
  expect([hasPiecesPerExchange(db), words('walrus'), words('giraffe'), countStale(db)]).toEqual([false, 1, 1, 1]);
  await runMigrationBatch(db, dir, 100, embedPiece);
  expect([embedded.length, versions()]).toEqual([n, [2, 2, 2]]);
  expect(await ids('@2', { mode: 'vector', limit: 1 })).toEqual(['long']);
});

it('puts texts with an identifier before those that only seem close, and leaves ordinary words as they are', async () => {
  for (const q of ['9221c38b4', 'batch_limit_analysis.ipynb', 'src/db.ts', 'initDatabase', 'MEMORY-041', '1.6.1-local.6', 'версия2'])
    expect([q, isIdentifier(q)]).toEqual([q, true]);
  for (const q of ['keepalive', 'Homebrew', 'бабушка', 'two words', 'commit 9221c38b4', '', '?', 'why?', '...'])
    expect([q, isIdentifier(q)]).toEqual([q, false]);
  for (let i = 0; i < 60; i++) await add('near' + i, 'nothing of it ' + i + ' @1');
  await add('wanted', 'fixed in 9221c38b4 @90');
  expect(await ids('9221c38b4', { limit: 3 })).toContain('wanted');
  expect((await ids('9221c38b4', { limit: 3 }))[0]).toBe('wanted');
});

it('finds the copies of a text by its hash, not by going through all stale rows', () => {
  expect(JSON.stringify(db.prepare('EXPLAIN QUERY PLAN ' + MARK_COPIES).all(2, 'x', 1))).toContain('text_hash=?');
});
