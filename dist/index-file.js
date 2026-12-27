import fs from 'fs';
import { deleteExchange, insertExchange } from './db.js';
import { breathe } from './file-lock.js';
import { getMaxMessageBytes, isOversizeExchange } from './message-size.js';
// IDs include the line range. An append may extend the last exchange, changing its ID.
// Prepare every replacement before retiring obsolete rows in the same transaction.
export async function indexFile(db, file, exchanges, append, embed, pause = breathe) {
    const old = db.prepare('SELECT id FROM exchanges WHERE archive_path = ?').all(file);
    const stale = new Set(old.map(row => row.id));
    const limit = getMaxMessageBytes();
    const updates = [];
    let skipped = 0;
    for (const exchange of exchanges) {
        const alreadyIndexed = stale.delete(exchange.id);
        if (alreadyIndexed && append)
            continue;
        if (isOversizeExchange(exchange, limit)) {
            skipped++;
            continue;
        }
        const names = exchange.toolCalls?.map(tc => tc.toolName);
        const vector = await embed(exchange.userMessage, exchange.assistantMessage, names);
        updates.push({ exchange, vector, names });
        if (updates.length % 20 === 0)
            await pause();
    }
    await pause(); // embedding took time: write only while the lock is still ours
    db.transaction(() => {
        for (const id of stale)
            deleteExchange(db, id);
        for (const { exchange, vector, names } of updates)
            insertExchange(db, exchange, vector, names);
    })();
    if (fs.existsSync(file + '.pending'))
        fs.unlinkSync(file + '.pending');
    return { indexed: updates.length, skipped };
}
