import { it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import Database from 'better-sqlite3';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { indexConversations } from '../src/indexer.js';
import { syncConversations } from '../src/sync.js';
import { formatResults } from '../src/search.js';

const embed = vi.hoisted(() => vi.fn(async () => new Array(384).fill(0.1)));
vi.mock('../src/embeddings.js', () => ({ initEmbeddings: vi.fn(), generateExchangeEmbeddings: embed }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }));

let projects: string, archive: string, dbPath: string;
beforeEach(() => {
  const root = fs.mkdtempSync(join(tmpdir(), 'index-'));
  projects = join(root, 'projects');
  archive = join(root, 'archive');
  dbPath = join(root, 'db.sqlite');
  vi.stubEnv('TEST_PROJECTS_DIR', projects);
  vi.stubEnv('TEST_ARCHIVE_DIR', archive);
  vi.stubEnv('EPISODIC_MEMORY_DB_PATH', dbPath);
  fs.mkdirSync(join(archive,'p'), {recursive:true});
  embed.mockClear();
  vi.mocked(query).mockReset().mockImplementation(async function*() {
    yield {type:'result', result:'<summary>done</summary>'} as any;
  } as any);
});
afterEach(() => vi.unstubAllEnvs());

function turn(text: string) {
  return ['user','assistant'].map((role, i) => JSON.stringify({
    type: role, uuid: role+text[0], timestamp: '2026-01-01T00:00:00.000Z',
    message: {role, content: i ? [{type:'text',text:'final answer'}] : text}
  })+'\n').join('');
}

function write(name: string, data: string, hours = 7) {
  const file = join(projects,'p',name+'.jsonl');
  fs.mkdirSync(join(file,'..'), {recursive:true});
  fs.writeFileSync(file, data);
  const old = Date.now()/1000 - 3600*hours;
  fs.utimesSync(file,old,old);
}

it('queues empty notes after six hours, shares fork summaries and handles tiny and sidechain files locally', async () => {
  const large = turn('x'.repeat(600));
  write('main',large);
  write('fork',large);
  write('active',large,5);
  write('tiny',turn('tiny'));
  write('main/subagents/agent-1',turn('subtask'.repeat(100)));
  const note = (name:string) => join(archive,'p',name+'-summary.txt');
  fs.writeFileSync(note('main'),'');
  await indexConversations(undefined,undefined,4);
  expect(query).toHaveBeenCalledTimes(1);
  expect(embed).toHaveBeenCalledTimes(5);
  for (const id of ['main','fork']) expect(fs.readFileSync(note(id),'utf8')).toBe('done');
  expect(fs.existsSync(note('active'))).toBe(false);
  expect(fs.readFileSync(note('tiny'),'utf8')).toContain('tiny final answer');
  expect(fs.readFileSync(note('main/subagents/agent-1'),'utf8')).toMatch(/^subtask.*final answer/);
  write('later',large);
  await indexConversations();
  expect(embed).toHaveBeenCalledTimes(6);
  await indexConversations();
  expect(embed).toHaveBeenCalledTimes(6);
  expect(query).toHaveBeenCalledTimes(1);
  write('main',turn('z'.repeat(600)));
  await indexConversations();
  expect(query).toHaveBeenCalledTimes(2);
});

it.each(['sync','index'])('preserves diverging generations and retries failed %s replacements', async mode => {
  const run = () => mode === 'sync' ? syncConversations(projects,archive) : indexConversations();
  const first = turn('one'), second = turn('two');
  write('a',first);
  await run();
  write('a',first+second);
  await run();
  expect(embed).toHaveBeenCalledTimes(2);
  write('a',second);
  embed.mockRejectedValueOnce(new Error('offline'));
  if (mode === 'index') await expect(run()).rejects.toThrow('offline');
  else expect((await run())?.errors).toHaveLength(1);
  await run();
  write('a',first);
  await run();
  const dir = join(archive,'p');
  const saved = fs.readdirSync(dir).filter(f => f.includes('.previous.')).map(f => fs.readFileSync(join(dir,f),'utf8'));
  expect(saved.sort()).toEqual([first+second,second].sort());
  const db = new Database(dbPath, {readonly:true});
  expect(db.prepare('SELECT user_message FROM exchanges').pluck().all()).toEqual(['one']);
  db.close();
  const output = await formatResults([{exchange: {project:'p', timestamp:'2026-01-01',archivePath:join(dir,'a.jsonl')},
    summary:'s'.repeat(1501)} as any]);
  expect(output).toContain('s'.repeat(1499)+'…');
});

it('skips identical legacy archives with newer timestamps, and clears marker work', async () => {
  write('same', turn('one'));
  write('marked',turn('Only use NO_INSIGHTS_FOUND'));
  await syncConversations(projects, archive);
  const file = join(archive,'p','same.jsonl');
  fs.utimesSync(file, new Date(), new Date());
  expect(fs.existsSync(join(archive,'p','marked.jsonl.pending'))).toBe(false);
  const result = await syncConversations(projects, archive);
  expect(result).toMatchObject({copied:0, indexed:0});
  expect(embed).toHaveBeenCalledTimes(1);
  const db = new Database(dbPath, {readonly:true});
  expect(db.prepare('EXPLAIN QUERY PLAN SELECT id FROM exchanges WHERE archive_path=?').get(file))
    .toMatchObject({detail:expect.stringContaining('idx_archive_path')});
  db.close();
});

it('charges the limit only for model calls', async () => {
  for (let i=0;i<12;i++) write('a'+i, turn('tiny'));
  write('z',turn('request'.repeat(100)));
  const result = await syncConversations(projects,archive,{summaryLimit:1,skipIndex:true});
  expect(result.summarized).toBe(13);
  expect(query).toHaveBeenCalledTimes(1);
});

it.each(['You need to log in to manage your quota.', 'exit'])('counts malformed responses and process errors per file: %s', async response => {
  write('a',turn('bad'.repeat(200)));
  write('b',turn('good'.repeat(200)));
  vi.mocked(query).mockImplementationOnce(async function*() {
    if (response === 'exit') throw new Error('Claude Code process exited with code 1');
    yield {type:'result',subtype:'success',result:response} as any;
  } as any);
  const run = () => syncConversations(projects,archive,{skipIndex:true});
  expect((await run()).summarized).toBe(1);
  expect((await run()).errors).toHaveLength(0);
  expect(query).toHaveBeenCalledTimes(2);
});
