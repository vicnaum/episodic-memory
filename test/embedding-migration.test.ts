import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, existsSync, readFileSync, writeFileSync, openSync, closeSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import Database from 'better-sqlite3';
import {
  EMBEDDING_VERSION,
  acquireMigrationLock,
  releaseMigrationLock,
  pickStaleBatch,
  runMigrationBatch,
  countStale,
} from '../src/embedding-migration.js';
import { generateEmbedding, initEmbeddings } from '../src/embeddings.js';
import { initDatabase, insertExchange } from '../src/db.js';

describe('embedding migration', () => {
  let testDir: string;
  let dbPath: string;
  let lockPath: string;

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'em-mig-test-'));
    dbPath = join(testDir, 'test.db');
    lockPath = join(testDir, '.migrate.lock');
    process.env.TEST_DB_PATH = dbPath;
    process.env.EPISODIC_MEMORY_CONFIG_DIR = testDir;
  });

  afterEach(() => {
    delete process.env.TEST_DB_PATH;
    delete process.env.EPISODIC_MEMORY_CONFIG_DIR;
    try { rmSync(testDir, { recursive: true, force: true }); } catch {}
  });

  /** `n` exchanges on this version, with a zero start vector. */
  function seed(n: number, version: number, prefix = 'r'): Database.Database {
    const db = initDatabase();
    for (let i = 0; i < n; i++) {
      insertExchange(db, { id: `${prefix}-${i}`, project: 'p', timestamp: 't', userMessage: `question ${i} about ${prefix}`,
        assistantMessage: `answer ${i} explaining the feature`, archivePath: '/x', lineStart: 1, lineEnd: 2 } as any,
        new Array(384).fill(0));
    }
    db.prepare('UPDATE exchanges SET embedding_version = ? WHERE id LIKE ?').run(version, prefix + '-%');
    return db;
  }

  it('exposes EMBEDDING_VERSION as a positive integer source-of-truth', () => {
    expect(typeof EMBEDDING_VERSION).toBe('number');
    expect(EMBEDDING_VERSION).toBeGreaterThanOrEqual(1);
  });

  it('acquireMigrationLock succeeds when no lock exists, then fails for a second caller', () => {
    const first = acquireMigrationLock(lockPath);
    expect(first).not.toBeNull();
    const second = acquireMigrationLock(lockPath);
    expect(second).toBeNull();
    releaseMigrationLock(first!);
    // After release the lock is available again
    const third = acquireMigrationLock(lockPath);
    expect(third).not.toBeNull();
    releaseMigrationLock(third!);
  });

  it('acquireMigrationLock claims a stale lock from a dead process', () => {
    // Simulate a stale lock: write a PID that does not exist.
    mkdirSync(testDir, { recursive: true });
    const FAKE_PID = 999999;
    writeFileSync(lockPath, String(FAKE_PID), 'utf-8');
    const handle = acquireMigrationLock(lockPath);
    expect(handle).not.toBeNull();
    releaseMigrationLock(handle!);
  });

  it('pickStaleBatch returns rows whose embedding_version is less than the current version, capped by limit', () => {
    seed(5, 0, 'stale').close();
    const db = seed(3, EMBEDDING_VERSION, 'fresh');
    const batch = pickStaleBatch(db, 3);
    expect(batch.length).toBe(3);
    for (const row of batch) {
      expect(row.id.startsWith('stale-')).toBe(true);
    }
    db.close();
  });

  it('runMigrationBatch end-to-end: re-embeds stale rows using the real encoder, advances embedding_version, is resumable across batches', async () => {
    const N = 5;
    const db = seed(N, 0);

    expect(countStale(db)).toBe(N);

    await initEmbeddings();
    // Process in two batches to verify resumability.
    const first = await runMigrationBatch(db, testDir, 3, generateEmbedding);
    expect(first).toBe(3);
    expect(countStale(db)).toBe(N - 3);

    const second = await runMigrationBatch(db, testDir, 10, generateEmbedding);
    expect(second).toBe(N - 3);
    expect(countStale(db)).toBe(0);

    // After migration, vec_exchanges has real (non-zero) vectors and rows
    const zero = Buffer.alloc(384 * 4);
    expect((db.prepare('SELECT embedding FROM vec_exchanges').pluck().all() as Buffer[]).some(v => v.equals(zero))).toBe(false);
    // Rows are stamped with the current EMBEDDING_VERSION.
    const versions = db.prepare('SELECT embedding_version FROM exchanges').all() as Array<{ embedding_version: number }>;
    expect(versions.every(v => v.embedding_version === EMBEDDING_VERSION)).toBe(true);

    db.close();
  }, 60000);

  it('runMigrationBatch is a no-op when another process already holds the lock', async () => {
    const db = seed(1, 0);

    // Pre-acquire the lock as if another process owns it.
    const lockPath = join(testDir, '.embedding-migration.lock');
    const pre = acquireMigrationLock(lockPath);
    expect(pre).not.toBeNull();

    const fakeEmbed = async () => Array.from({ length: 384 }, () => 0);
    const result = await runMigrationBatch(db, testDir, 10, fakeEmbed);
    expect(result).toBeNull();
    // Still stale; nothing was written.
    const row = db.prepare(`SELECT embedding_version FROM exchanges WHERE id = 'r-0'`).get() as { embedding_version: number };
    expect(row.embedding_version).toBe(0);

    releaseMigrationLock(pre!);
    db.close();
  });
});
