import fs from 'fs';
import { deleteExchange, insertExchange } from './db.js';
import { breathe } from './file-lock.js';
import { getMaxMessageBytes, isOversizeExchange } from './message-size.js';
import type { ConversationExchange } from './types.js';
import type Database from 'better-sqlite3';

type Embed = typeof import('./embeddings.js').generateExchangeEmbedding;

// IDs include the line range. An append may extend the last exchange, changing its ID.
// Prepare every replacement before retiring obsolete rows in the same transaction.
export async function indexFile(db: Database.Database, file: string, exchanges: ConversationExchange[],
  append: boolean, embed: Embed, pause: () => Promise<void> = breathe) {
  const old = db.prepare('SELECT id FROM exchanges WHERE archive_path = ?').all(file) as { id: string }[];
  const stale = new Set(old.map(row => row.id));
  const limit = getMaxMessageBytes();
  const updates: { exchange: ConversationExchange; vector: Awaited<ReturnType<Embed>>; names?: string[] }[] = [];
  let skipped = 0;
  for (const exchange of exchanges) {
    const alreadyIndexed = stale.delete(exchange.id);
    if (alreadyIndexed && append) continue;
    if (isOversizeExchange(exchange, limit)) {
      skipped++;
      continue;
    }
    const names = exchange.toolCalls?.map(tc => tc.toolName);
    const vector = await embed(exchange.userMessage, exchange.assistantMessage, names);
    updates.push({ exchange, vector, names });
    if (updates.length % 20 === 0) await pause();
  }
  await pause();   // embedding took time: write only while the lock is still ours
  db.transaction(() => {
    for (const id of stale) deleteExchange(db, id);
    for (const { exchange, vector, names } of updates) insertExchange(db, exchange, vector, names);
  })();
  if (fs.existsSync(file + '.pending')) fs.unlinkSync(file + '.pending');
  return { indexed: updates.length, skipped };
}
