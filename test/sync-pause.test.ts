import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
const { embed, summarize } = vi.hoisted(() => ({
  embed: vi.fn(async () => new Array(384).fill(0.1) as number[]),
  summarize: vi.fn(async () => 'a summary'),
}));
vi.mock('../src/embeddings.js', () => ({ initEmbeddings: async () => {}, generateExchangeEmbeddings: embed }));
vi.mock('../src/summarizer.js', async () => ({
  ...(await vi.importActual<object>('../src/summarizer.js')), summarizeConversation: summarize,
}));
import { initDatabase } from '../src/db.js';
import { LockLostError } from '../src/file-lock.js';
import { syncConversations } from '../src/sync.js';

let root: string, source: string, archive: string;
beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(), 'em-pause-'));
  source = join(root, 'source');
  archive = join(root, 'archive');
  fs.mkdirSync(join(source, 'p'), { recursive: true });
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

function write(name: string, text = 'question '.repeat(100)) {
  const file = join(source, 'p', name + '.jsonl');
  const at = '2026-01-01T00:00:00Z';
  fs.writeFileSync(file, [
    { type: 'user', uuid: 'u', timestamp: at, message: { role: 'user', content: text } },
    { type: 'assistant', uuid: 'a', timestamp: at, message: { role: 'assistant', content: [{ type: 'text', text: 'answer' }] } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  fs.utimesSync(file, 1.7e9, 1.7e9);
}

it('lets timers run while it walks unchanged files', async () => {
  for (let i = 0; i < 200; i++) write('f' + i);
  await syncConversations(source, archive, { skipIndex: true, skipSummaries: true });
  let ticks = 0;
  const timer = setInterval(() => ticks++, 1);
  await syncConversations(source, archive, { skipIndex: true, skipSummaries: true });
  clearInterval(timer);
  expect(ticks).toBeGreaterThan(5);
});

it('closes every transcript it only looked into', async () => {
  for (let i = 0; i < 5; i++) write('f' + i, 'question '.repeat(30000));
  const streams: fs.ReadStream[] = [];
  const create = fs.createReadStream;
  vi.spyOn(fs, 'createReadStream').mockImplementation(((...args: any[]) => {
    const stream = (create as any)(...args);
    streams.push(stream);
    return stream;
  }) as any);
  await syncConversations(source, archive, { skipIndex: true, skipSummaries: true });
  expect(streams).toHaveLength(5);
  await vi.waitFor(() => expect(streams.every(stream => stream.closed)).toBe(true));
});

it('stops between two files when the lock is lost', async () => {
  for (const name of ['a', 'b', 'c', 'd']) write(name);
  let calls = 0;
  const pause = async () => { if (++calls === 3) throw new LockLostError(); };
  await expect(syncConversations(source, archive, { skipIndex: true, skipSummaries: true, pause })).rejects.toThrow(LockLostError);
  expect(fs.readdirSync(join(archive, 'p')).filter(f => f.endsWith('.jsonl'))).toHaveLength(2);
});

it.each(['index', 'summary'])('writes nothing when the lock was lost during a long %s step', async step => {
  write('a');
  let lost = false;
  const pause = async () => { if (lost) throw new LockLostError(); };
  const slow = step === 'index' ? embed : summarize;
  slow.mockImplementationOnce(async () => { lost = true; return step === 'index' ? new Array(384).fill(0.1) : 'a summary'; });
  process.env.EPISODIC_MEMORY_DB_PATH = join(root, 'db.sqlite');
  try {
    await expect(syncConversations(source, archive, { pause, skipIndex: step !== 'index', skipSummaries: step === 'index' }))
      .rejects.toThrow(LockLostError);
    expect(slow).toHaveBeenCalled();
    if (step === 'index') {
      const db = initDatabase();
      expect(db.prepare('SELECT count(*) n FROM exchanges').get()).toEqual({ n: 0 });
      db.close();
      expect(fs.existsSync(join(archive, 'p', 'a.jsonl.pending'))).toBe(true);   // the next sync does it
    } else {
      expect(fs.readdirSync(join(archive, 'p')).filter(f => f.includes('summary'))).toEqual([]);
    }
  } finally {
    delete process.env.EPISODIC_MEMORY_DB_PATH;
  }
});

it('pauses inside large files too, and a lost lock leaves the archive as it was', async () => {
  write('big', 'x'.repeat(40 << 20));
  const quiet = { skipIndex: true, skipSummaries: true };
  await syncConversations(source, archive, quiet);
  const file = join(source, 'p', 'big.jsonl');
  fs.appendFileSync(file, '{}\n');
  const before = fs.statSync(join(archive, 'p', 'big.jsonl')).size;
  let calls = 0;
  const pause = async () => { if (++calls === 3) throw new LockLostError(); };
  await expect(syncConversations(source, archive, { ...quiet, pause })).rejects.toThrow(LockLostError);
  expect(fs.statSync(join(archive, 'p', 'big.jsonl')).size).toBe(before);
  expect(fs.readdirSync(join(archive, 'p')).filter(f => f.includes('.tmp.'))).toEqual([]);
});

it('a transcript that could not be read is tried again, not excluded for good', async () => {
  write('a');
  const quiet = { skipIndex: true, summaryLimit: 1 };
  await syncConversations(source, archive, { ...quiet, summaryLimit: 0 });
  const open = fs.openSync;
  const broken = vi.spyOn(fs, 'openSync').mockImplementation(((file: any, ...rest: any[]) => {
    if (String(file).endsWith('.jsonl')) throw Object.assign(new Error('EIO: read failed'), { code: 'EIO' });
    return (open as any)(file, ...rest);
  }) as any);
  expect((await syncConversations(source, archive, quiet)).errors).toHaveLength(1);
  broken.mockRestore();
  expect((await syncConversations(source, archive, quiet)).summarized).toBe(1);
});

it('reads neither the summary backlog nor excluded transcripts again when nothing changed', async () => {
  write('waiting');
  write('excluded', 'DO NOT INDEX THIS CHAT '.repeat(40) + '<INSTRUCTIONS-TO-EPISODIC-MEMORY>DO NOT INDEX THIS CHAT</INSTRUCTIONS-TO-EPISODIC-MEMORY>');
  const run = (summaryLimit: number, skipSummaries = false) => syncConversations(source, archive, { skipIndex: true, summaryLimit, skipSummaries });
  await run(0);
  const opened: string[] = [];
  const open = fs.openSync;
  vi.spyOn(fs, 'openSync').mockImplementation(((file: any, ...rest: any[]) => {
    if (String(file).endsWith('.jsonl')) opened.push(String(file));
    return (open as any)(file, ...rest);
  }) as any);
  await run(0);
  expect(opened).toEqual([]);
  fs.rmSync(join(source, 'p', 'waiting.jsonl'));   // only the excluded one is left: no model call
  await run(1);
  expect(opened).toHaveLength(1);
  await run(1);
  expect(opened).toHaveLength(1);
});
