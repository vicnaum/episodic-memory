import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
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

it('stops between two files when the lock is lost', async () => {
  for (const name of ['a', 'b', 'c', 'd']) write(name);
  let calls = 0;
  const pause = async () => { if (++calls === 3) throw new LockLostError(); };
  await expect(syncConversations(source, archive, { skipIndex: true, skipSummaries: true, pause })).rejects.toThrow(LockLostError);
  expect(fs.readdirSync(join(archive, 'p')).filter(f => f.endsWith('.jsonl'))).toHaveLength(2);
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
