import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, existsSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import Database from 'better-sqlite3';
import { acquireFileLock, releaseFileLock, type FileLockHandle } from '../src/file-lock.js';
import { initDatabase, insertExchange } from '../src/db.js';

/**
 * index-cli and sync-cli write the same index and archive. Hold the real
 * v1.4.2 lock and ensure index-cli exits before database work.
 */

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const INDEX_CLI = join(REPO_ROOT, 'dist', 'index-cli.js');

interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

describe('--help', () => {
  const COMMANDS = ['', '--compact', '--upgrade-search', '--rebuild', '--repair', '--verify', '--cleanup', '--session'];
  it.each([
    ...COMMANDS.flatMap(command => [['cli/index-conversations.js', command, '--help'], ['cli/index-conversations.js', command, '-h']]),
    ...['compact', 'upgrade-search', 'rebuild', 'index-all', ''].map(command => ['dist/index-cli.js', command, '--help']),
  ])('only explains: %s %s %s', (script, command, help) => {
    const dir = mkdtempSync(join(tmpdir(), 'episodic-memory-help-'));
    try {
      const result = spawnSync(process.execPath, [join(REPO_ROOT, script), ...(command ? [command] : []), help], {
        env: { ...process.env, EPISODIC_MEMORY_CONFIG_DIR: join(dir, 'config'), EPISODIC_MEMORY_DB_PATH: join(dir, 'db.sqlite'),
          TEST_PROJECTS_DIR: join(dir, 'projects'), TEST_ARCHIVE_DIR: join(dir, 'archive') },
        encoding: 'utf-8', timeout: 20_000, input: '',
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(script.startsWith('cli') ? 'USAGE:' : 'episodic-memory index --help');
      expect(readdirSync(dir)).toEqual([]);   // no database, lock, log or archive
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('index-cli single-instance lock (#97)', () => {
  let testDir: string;
  let envOverrides: Record<string, string>;
  let lockPath: string;
  let heldLock: FileLockHandle | null = null;

  function runIndexCli(args: string[]): RunResult {
    const env = { ...process.env, ...envOverrides };
    delete env.EPISODIC_MEMORY_DB_PATH;
    const result = spawnSync(process.execPath, [INDEX_CLI, ...args], {
      env,
      timeout: 120_000,
      encoding: 'utf-8',
    });
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  }

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'episodic-memory-index-lock-'));
    // Isolate all paths used by index-cli before spawning the child process.
    mkdirSync(join(testDir, 'projects'), { recursive: true });
    mkdirSync(join(testDir, 'archive'), { recursive: true });
    mkdirSync(join(testDir, 'config', 'logs'), { recursive: true });

    envOverrides = {
      TEST_PROJECTS_DIR: join(testDir, 'projects'),
      TEST_ARCHIVE_DIR: join(testDir, 'archive'),
      TEST_DB_PATH: join(testDir, 'test.db'),
      EPISODIC_MEMORY_CONFIG_DIR: join(testDir, 'config'),
    };

    // Pin the v1.4.2 path independently of getSyncLockPath().
    lockPath = join(testDir, 'config', 'logs', 'episodic-memory-sync.lock');
  });

  afterEach(() => {
    if (heldLock) {
      releaseFileLock(heldLock);
      heldLock = null;
    }
    try { rmSync(testDir, { recursive: true, force: true }); } catch {}
  });

  it('upgrades an older database by command while a sync holds its lock, and compact waits for the upgrade', () => {
    const file = envOverrides.TEST_DB_PATH;
    process.env.EPISODIC_MEMORY_DB_PATH = file;
    let db = initDatabase();
    insertExchange(db, { id: 'a', project: 'p', timestamp: 't', userMessage: 'walrus', assistantMessage: 'short', archivePath: '/x',
      lineStart: 1, lineEnd: 2 } as any, new Array(384).fill(0.1));
    db.exec(`DROP TABLE search_state; DROP TABLE search_texts; DROP TABLE text_pieces; DROP TABLE vec_text_pieces;
      DROP TABLE texts_fts; UPDATE exchanges SET embedding_version = 1`);
    db.close();
    delete process.env.EPISODIC_MEMORY_DB_PATH;
    heldLock = acquireFileLock(lockPath);
    const result = runIndexCli(['upgrade-search']);
    expect(result.stdout).toContain('The search index is complete.');
    db = new Database(file);
    expect(db.prepare('SELECT embedding_version FROM exchanges').pluck().all()).toEqual([2]);
    db.close();
    releaseFileLock(heldLock!);
    heldLock = acquireFileLock(join(testDir, 'config', 'conversation-index', '.embedding-migration.lock'));
    const refused = runIndexCli(['compact']);
    expect([refused.status, refused.stderr]).toEqual([1, expect.stringContaining('try again')]);
    expect(existsSync(lockPath)).toBe(false);
  });

  it('skips `index-all --no-summaries` with status 0 while the sync lock is held', () => {
    heldLock = acquireFileLock(lockPath);
    expect(heldLock).not.toBeNull();

    const result = runIndexCli(['index-all', '--no-summaries']);

    expect(result.status).toBe(0);
    expect(result.stderr).toContain(`sync already running (pid ${process.pid}); skipping`);
    expect(result.stdout).not.toMatch(/Initializing database/);
    expect(existsSync(join(testDir, 'test.db'))).toBe(false);
  });

  it('skips `verify`, which can initialize and migrate the database', () => {
    heldLock = acquireFileLock(lockPath);
    expect(heldLock).not.toBeNull();

    const result = runIndexCli(['verify']);

    expect(result.status).toBe(0);
    expect(result.stderr).toMatch(/sync already running.*skipping/);
    expect(result.stdout).not.toMatch(/Verifying conversation index/);
    expect(existsSync(join(testDir, 'test.db'))).toBe(false);
  });

  it('releases the lock after an uncontended run', () => {
    const result = runIndexCli(['verify']);

    expect(result.status).toBe(0);
    expect(result.stderr).not.toMatch(/sync already running/);
    expect(result.stdout).toMatch(/Verification Results/);
    expect(existsSync(lockPath)).toBe(false);
    expect(existsSync(`${lockPath}.lock`)).toBe(false);
  });

  it('releases the lock when a command exits non-zero, so a failure cannot wedge later runs', () => {
    // Missing ID exits after the module-level lock is acquired.
    const failed = runIndexCli(['index-session']);

    expect(failed.status).toBe(1);
    expect(failed.stderr).toMatch(/Usage: index-cli index-session <session-id>/);
    expect(failed.stderr).not.toMatch(/sync already running/);
    expect(existsSync(lockPath)).toBe(false);
    expect(existsSync(`${lockPath}.lock`)).toBe(false);

    const next = runIndexCli(['verify']);
    expect(next.status).toBe(0);
    expect(next.stderr).not.toMatch(/sync already running/);
    expect(next.stdout).toMatch(/Verification Results/);
  });
});
