import type Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { getDbPath } from './paths.js';
import { initDatabase, VECTOR_TABLE } from './db.js';
import { dropUnusedText, PIECE_VECTOR_TABLE, searchIndexOn } from './search-index.js';

const BATCH = 5000;

function fill(db: Database.Database): number {
  let changed = 0;
  const update = db.prepare(`UPDATE exchanges SET text_hash = text_hash(user_message, assistant_message)
    WHERE rowid IN (SELECT rowid FROM exchanges WHERE text_hash IS NULL LIMIT ?)`);
  for (;;) {
    const n = update.run(BATCH).changes;
    changed += n;
    if (n < BATCH) return changed;
  }
}

/** Tool calls without their inputs and results, in the order they were stored. */
function dropToolContents(db: Database.Database): number {
  const { n } = db.prepare(`SELECT count(*) AS n FROM tool_calls
    WHERE tool_input IS NOT NULL OR tool_result IS NOT NULL`).get() as { n: number };
  if (!n) return 0;
  const count = () => (db.prepare('SELECT count(*) AS n FROM tool_calls').get() as { n: number }).n;
  const { sql } = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'tool_calls'`)
    .get() as { sql: string };
  const indexes = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'tool_calls'
    AND sql IS NOT NULL`).all() as { sql: string }[];
  db.pragma('foreign_keys = OFF');
  try {
    // IMMEDIATE: a sync that writes meanwhile waits instead of being lost between copy and drop.
    db.transaction(() => {
      const before = count();
      db.exec(sql.replace(/tool_calls/, 'tool_calls_new'));
      db.exec(`INSERT INTO tool_calls_new (id, exchange_id, tool_name, is_error, timestamp)
        SELECT id, exchange_id, tool_name, is_error, timestamp FROM tool_calls ORDER BY rowid`);
      db.exec('DROP TABLE tool_calls; ALTER TABLE tool_calls_new RENAME TO tool_calls');
      for (const index of indexes) db.exec(index.sql);
      if (count() !== before) throw new Error('tool calls got lost, nothing was changed');
    }).immediate();
  } finally {
    db.pragma('foreign_keys = ON');
  }
  return n;
}

/**
 * vec0 keeps a block as long as one vector is left in it, and every search reads all blocks. A database whose rows were
 * rewritten again and again can hold many times its vectors in nearly empty blocks. -> blocks saved
 */
function rebuildVectors(db: Database.Database, table: string, id: string, create: string): number {
  const blocks = () => (db.prepare(`SELECT count(*) AS n FROM ${table}_chunks`).get() as { n: number }).n;
  const rows = () => (db.prepare(`SELECT count(*) AS n FROM ${table}_rowids`).get() as { n: number }).n;
  const { size } = db.prepare(`SELECT coalesce(max(size), 1024) AS size FROM ${table}_chunks`)
    .get() as { size: number };
  const [blocksBefore, rowsBefore] = [blocks(), rows()];
  if (blocksBefore <= Math.ceil(rowsBefore / size) + 1) return 0;
  db.transaction(() => {
    db.exec(`CREATE TABLE vectors_copy AS SELECT ${id} AS id, embedding FROM ${table};
      DROP TABLE ${table}; ${create};
      INSERT INTO ${table} (${id}, embedding) SELECT id, embedding FROM vectors_copy;
      DROP TABLE vectors_copy`);
    if (rows() !== rowsBefore) throw new Error('vectors got lost, nothing was changed');
  }).immediate();
  return blocksBefore - blocks();
}

/** Pieces and keywords of texts that no exchange has any more: an older version still running leaves them behind. */
function dropUnusedTexts(db: Database.Database): void {
  const unused = db.prepare(`SELECT text_hash FROM search_texts AS t
    WHERE NOT EXISTS (SELECT 1 FROM exchanges WHERE text_hash = t.text_hash)`).pluck().all() as string[];
  db.transaction(() => { for (const hash of unused) dropUnusedText(db, hash); }).immediate();
}

/**
 * One-time clean-up of an older database: removes stored tool inputs and results (they stay in the
 * archived transcripts), computes the text hash search groups copies by, packs the vectors, and gives the
 * space back.
 * Safe to repeat. The caller holds the sync lock and the migration lock.
 */
export function compactDatabase(): void {
  const file = getDbPath();
  const size = () => fs.statSync(file).size;
  const before = size();
  const disk = fs.statfsSync(path.dirname(file));
  // Worst case: the rewritten file, plus the same again in the write-ahead log.
  if (disk.bavail * disk.bsize < before * 2 + 1e9) {
    throw new Error(`Needs ${Math.ceil((before * 2 + 1e9) / 1e9)} GB free disk space`);
  }
  const db = initDatabase();
  try {
    db.pragma('busy_timeout = 60000');
    const tools = dropToolContents(db);
    const hashed = fill(db);
    let blocks = rebuildVectors(db, 'vec_exchanges', 'id', VECTOR_TABLE);
    if (searchIndexOn(db)) {
      dropUnusedTexts(db);
      blocks += rebuildVectors(db, 'vec_text_pieces', 'rowid', PIECE_VECTOR_TABLE);
    }
    db.exec('VACUUM');
    db.pragma('wal_checkpoint(TRUNCATE)');
    const check = db.pragma('quick_check', { simple: true });
    if (check !== 'ok') throw new Error(`Database check failed: ${check}`);
    console.log(`Compacted: contents of ${tools} tool calls removed, ${hashed} texts hashed, ` +
      `${blocks} spare vector blocks removed, ` +
      `${(before / 1e9).toFixed(2)} GB -> ${(size() / 1e9).toFixed(2)} GB`);
  } finally {
    db.close();
  }
}
