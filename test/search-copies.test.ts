import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// One number decides the distance: "near" texts are close to every query, the others further away.
const vector = (text: string) => {
  const v = new Array(384).fill(0);
  const angle = Number(/@(\d+)/.exec(text)?.[1] ?? 0) / 100;
  v[0] = Math.cos(angle);
  v[1] = Math.sin(angle);
  return v;
};
vi.mock('../src/embeddings.js', () => ({
  initEmbeddings: async () => {},
  generateQueryEmbedding: async (text: string) => vector(text),
}));

import { initDatabase, insertExchange } from '../src/db.js';
import { formatResults, searchConversations, searchMultipleConcepts } from '../src/search.js';
import { compactDatabase } from '../src/compact.js';

let dir: string;
let count = 0;
beforeEach(() => {
  dir = fs.mkdtempSync(join(tmpdir(), 'em-copies-'));
  process.env.EPISODIC_MEMORY_DB_PATH = join(dir, 'db.sqlite');
});
afterEach(() => {
  delete process.env.EPISODIC_MEMORY_DB_PATH;
  fs.rmSync(dir, { recursive: true, force: true });
});

function add(file: string, text: string, more: Record<string, unknown> = {}, mtime = 1000) {
  const archivePath = join(dir, file + '.jsonl');
  fs.writeFileSync(archivePath, '{}\n');
  fs.utimesSync(archivePath, mtime, mtime);
  const db = initDatabase();
  insertExchange(db, { id: 'e' + ++count, project: 'p', timestamp: '2026-01-01T00:00:00Z', userMessage: text,
    assistantMessage: 'answer', archivePath, lineStart: 1, lineEnd: 2, ...more } as any, vector(text));
  db.close();
}
const files = (results: { exchange: { archivePath: string } }[]) =>
  results.map(r => r.exchange.archivePath.slice(dir.length + 1, -6));

it.each(['vector', 'text', 'both'] as const)('shows a text once, at its newest place, and still fills the limit (%s)', async mode => {
  for (let i = 0; i < 120; i++) add('fork' + i, 'topic @1', {}, 1000 + (i === 77 ? 5000 : i));
  for (let i = 2; i < 6; i++) add('other' + i, `topic @${i}`, { timestamp: `2025-01-0${9 - i}T00:00:00Z` });
  const results = await searchConversations('topic', { mode, limit: 4 });
  expect(files(results)).toEqual(['fork77', 'other2', 'other3', 'other4']);
  expect(results.map(r => r.copies)).toEqual([119, 0, 0, 0]);
  const text = await formatResults(results);
  expect(text.match(/also in 119 copies/g)).toHaveLength(1);
  expect(text).not.toContain('also in 0');
});

it('finds a match behind more than 4096 nearer rows that are filtered out or copies', async () => {
  const db = initDatabase();
  db.transaction(() => {
    for (let i = 0; i < 4100; i++) {
      insertExchange(db, { id: 'n' + i, project: 'other', timestamp: '2026-01-01T00:00:00Z', userMessage: 'near @1',
        assistantMessage: 'answer', archivePath: join(dir, 'none.jsonl'), lineStart: 1, lineEnd: 2 } as any, vector('@1'));
    }
  })();
  db.close();
  add('wanted', 'far @50', { project: 'mine' });
  expect(files(await searchConversations('q @1', { mode: 'vector', limit: 1, project: 'mine' }))).toEqual(['wanted']);
  const all = await searchConversations('q @1', { mode: 'vector', limit: 2 });
  expect(files(all)).toEqual(['none', 'wanted']);
  expect(all[0].copies).toBe(4099);
});

it('counts copies without a stored hash, wherever they are', async () => {
  add('a', 'topic one', { timestamp: '2025-01-01T00:00:00Z' });
  add('b', 'topic two', { timestamp: '2024-01-01T00:00:00Z' });
  add('c', 'topic one', { id: 'plain', timestamp: '2023-01-01T00:00:00Z' });
  add('d', 'topic one', { id: 'elsewhere', timestamp: '2023-01-01T00:00:00Z', project: 'other' });
  const db = initDatabase();
  db.exec("UPDATE exchanges SET text_hash = NULL WHERE id IN ('plain', 'elsewhere')");
  db.close();
  const one = async (project?: string) => (await searchConversations('topic', { mode: 'text', limit: 1, project }))
    .map(r => [...files([r]), r.copies]);
  expect(await one()).toEqual([['a', 2]]);
  expect(await one('p')).toEqual([['a', 1]]);
});

it('counts only copies that pass the filters, and prefers the main thread over a subagent copy', async () => {
  add('a', 'topic @1', { project: 'one' });
  add('b', 'topic @1', { project: 'two' }, 9000);
  add('c', 'topic @1', { project: 'one', isSidechain: true }, 9000);
  const [hit, ...rest] = await searchConversations('topic', { mode: 'vector', project: 'one' });
  expect([files([hit]), hit.copies, rest]).toEqual([['a'], 1, []]);
  const main = await searchConversations('topic', { mode: 'vector', project: 'one', include_sidechains: false });
  expect(main[0].copies).toBe(0);
});

it('finds several concepts in one conversation even when a newer fork has only one of them', async () => {
  for (const f of ['original', 'fork']) {
    add(f, 'first @1', {}, f === 'fork' ? 2000 : 1000);
    add(f, 'second @50', { lineStart: 3, lineEnd: 4 }, f === 'fork' ? 2000 : 1000);
  }
  add('partial', 'first @1', {}, 3000);
  const results = await searchMultipleConcepts(['q @1', 'q @50'], { limit: 1 });
  expect(files(results)).toEqual(['fork']);
  expect(results[0].copies).toBe(1);
});

it('stores tool calls without inputs and results, and compacts an older database without changing the search', async () => {
  const call = (id: string, toolName: string, isError = false) => ({ id, exchangeId: 'old', toolName, isError,
    toolInput: { secret: 'input' }, toolResult: 'result', timestamp: '2026-01-01T00:00:00Z' });
  add('a', 'topic @1', { id: 'old', toolCalls: [call('z', 'Read'), call('b', 'Bash', true), call('m', 'Read')] });
  add('b', 'topic @1', {}, 2000);
  add('c', 'topic @2');
  let db = new Database(process.env.EPISODIC_MEMORY_DB_PATH!);
  expect(db.prepare('SELECT count(*) n FROM tool_calls WHERE tool_input IS NOT NULL OR tool_result IS NOT NULL').get()).toEqual({ n: 0 });
  // As an older version left it.
  db.exec("UPDATE tool_calls SET tool_input = 'x', tool_result = 'y'; UPDATE exchanges SET text_hash = NULL");
  db.close();
  // Rows rewritten again and again, as the old index-all did: blocks with a few vectors left stay behind.
  db = initDatabase();
  const put = db.prepare('INSERT INTO vec_exchanges (id, embedding) VALUES (?, ?)');
  const junk = Buffer.from(new Float32Array(vector('@99')).buffer);
  db.transaction(() => { for (let i = 0; i < 3000; i++) put.run('gone' + i, junk); })();
  db.transaction(() => { for (let i = 0; i < 3000; i++) if (i % 500) db.prepare('DELETE FROM vec_exchanges WHERE id = ?').run('gone' + i); })();
  const blocks = () => (db.prepare('SELECT count(*) n FROM vec_exchanges_chunks').get() as { n: number }).n;
  expect(blocks()).toBeGreaterThan(1);
  db.close();
  const search = async () => (await searchConversations('topic', { mode: 'both' })).map(r => [r.exchange.id, r.copies]);
  const before = await search();
  expect(before.map(r => r[1])).toEqual([1, 0]);
  compactDatabase();
  compactDatabase();
  expect(await search()).toEqual(before);
  db = new Database(process.env.EPISODIC_MEMORY_DB_PATH!);
  expect(db.prepare('SELECT id, tool_name, is_error, tool_input, tool_result FROM tool_calls ORDER BY rowid').all()).toEqual([
    { id: 'z', tool_name: 'Read', is_error: 0, tool_input: null, tool_result: null },
    { id: 'b', tool_name: 'Bash', is_error: 1, tool_input: null, tool_result: null },
    { id: 'm', tool_name: 'Read', is_error: 0, tool_input: null, tool_result: null }]);
  expect(db.prepare('SELECT count(*) n FROM exchanges WHERE text_hash IS NULL').get()).toEqual({ n: 0 });
  expect(blocks()).toBe(1);
  // Deleting an exchange still takes its tool calls with it, and the indexes are back.
  db.pragma('foreign_keys = ON');
  db.exec("DELETE FROM exchanges WHERE id = 'old'");
  expect(db.prepare('SELECT count(*) n FROM tool_calls').get()).toEqual({ n: 0 });
  expect(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name IN ('idx_tool_name', 'idx_tool_exchange')").get()).toEqual({ n: 2 });
  db.close();
});
