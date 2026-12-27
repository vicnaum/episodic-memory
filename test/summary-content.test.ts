import { expect, it } from 'vitest';
import fs from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { shouldQueueForSummary } from '../src/summary-sentinel.js';

it('does not summarize again a transcript that was only compressed or cloned, but one that changed', () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'em-summary-'));
  try {
    const file = join(dir, 'a.jsonl'), note = join(dir, 'a-summary.txt');
    const old = Date.now() / 1000 - 86400;
    fs.writeFileSync(file, 'one');
    fs.utimesSync(file, old, old);
    fs.writeFileSync(note, 'A real summary.');
    const s = fs.statSync(file);
    fs.writeFileSync(note + '.state', JSON.stringify({ version: [s.ino, s.size, s.mtimeMs, s.ctimeMs].join('/'), attempts: 0, date: '2026-01-01' }));
    expect(shouldQueueForSummary(note)).toBe(false);
    fs.copyFileSync(file, file + '.new');
    fs.utimesSync(file + '.new', old, old);
    fs.renameSync(file + '.new', file);
    expect(fs.statSync(file).ino).not.toBe(s.ino);
    expect(shouldQueueForSummary(note)).toBe(false);
    fs.writeFileSync(file, 'two!');
    fs.utimesSync(file, old, old);
    expect(shouldQueueForSummary(note)).toBe(true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
