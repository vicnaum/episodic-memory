import fs from 'fs';
import { deleteExchange, insertExchange, textHash } from './db.js';
import { breathe } from './file-lock.js';
import { getMaxMessageBytes, isOversizeExchange } from './message-size.js';
import { hasPieces, searchIndexOn } from './search-index.js';
import type { ConversationExchange } from './types.js';
import type Database from 'better-sqlite3';

type Embed = typeof import('./embeddings.js').generateExchangeEmbeddings;

/** The vectors an exchange still needs: a copy of a known text brings its own start vector, never the pieces again. */
export async function embedExchange(db: Database.Database, exchange: ConversationExchange, embed: Embed) {
  const names = exchange.toolCalls?.map(tc => tc.toolName);
  const { userMessage: user, assistantMessage: assistant } = exchange;
  const startOnly = !searchIndexOn(db) || hasPieces(db, textHash(user, assistant));
  return { exchange, names, vectors: await embed(user, assistant, names, startOnly) };
}

// IDs include the line range. An append may extend the last exchange, changing its ID.
// Prepare every replacement before retiring obsolete rows in the same transaction.
export async function indexFile(db: Database.Database, file: string, exchanges: ConversationExchange[],
  append: boolean, embed: Embed, pause: () => Promise<void> = breathe) {
  const old = db.prepare('SELECT id FROM exchanges WHERE archive_path = ?').all(file) as { id: string }[];
  const stale = new Set(old.map(row => row.id));
  const limit = getMaxMessageBytes();
  const updates: Awaited<ReturnType<typeof embedExchange>>[] = [];
  let skipped = 0;
  for (const exchange of exchanges) {
    const alreadyIndexed = stale.delete(exchange.id);
    if (alreadyIndexed && append) continue;
    if (isOversizeExchange(exchange, limit)) {
      skipped++;
      continue;
    }
    updates.push(await embedExchange(db, exchange, embed));
    if (updates.length % 20 === 0) await pause();
  }
  await pause();   // embedding took time: write only while the lock is still ours
  db.transaction(() => {
    // New rows first: a text that only moved to another line keeps its pieces.
    for (const { exchange, vectors, names } of updates) insertExchange(db, exchange, vectors, names);
    for (const id of stale) deleteExchange(db, id);
  }).immediate();
  if (fs.existsSync(file + '.pending')) fs.unlinkSync(file + '.pending');
  return { indexed: updates.length, skipped };
}
