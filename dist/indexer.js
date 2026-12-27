import fs from 'fs';
import path from 'path';
import { initDatabase } from './db.js';
import { parseConversation } from './parser.js';
import { initEmbeddings, generateExchangeEmbeddings } from './embeddings.js';
import { getArchiveDir, getExcludedProjects, getConversationSourceDirs, findJsonlFiles, statIfExists } from './paths.js';
import { SummaryBatch, shouldQueueForSummary } from './summary-sentinel.js';
import { breathe, LockLostError } from './file-lock.js';
import { copyIfNewer } from './archive.js';
import { indexFile } from './index-file.js';
import { shouldSkipConversation } from './sync.js';
export async function indexConversations(limitToProject, maxConversations, concurrency = 1, noSummaries = false, sessionId, pause = breathe // called between files; throws when the run has to stop
) {
    const db = initDatabase();
    const root = getArchiveDir();
    const summaries = new SummaryBatch(root, pause);
    const excluded = new Set(getExcludedProjects());
    let processed = 0, indexed = 0, skipped = 0;
    let loaded = false;
    const pending = [];
    try {
        // One pass over paths rather than one table scan per unchanged file.
        const rows = db.prepare('SELECT archive_path FROM exchanges GROUP BY archive_path').all();
        const known = new Set(rows.map(r => r.archive_path));
        for (const dir of getConversationSourceDirs()) {
            for (const project of fs.readdirSync(dir)) {
                const base = path.join(dir, project);
                if (excluded.has(project) || (limitToProject && project !== limitToProject) ||
                    !statIfExists(base)?.isDirectory())
                    continue;
                for (const name of findJsonlFiles(base, excluded)) {
                    if (sessionId && !name.includes(sessionId))
                        continue;
                    await pause();
                    const file = path.join(root, project, name);
                    let change, exchanges;
                    try {
                        change = await copyIfNewer(path.join(base, name), file, pause);
                        const needsIndex = change !== 'same' || !known.has(file) || fs.existsSync(file + '.pending');
                        const needsSummary = !noSummaries && !summaries.stopped &&
                            shouldQueueForSummary(file.replace(/\.jsonl$/, '-summary.txt'));
                        if ((!needsIndex && !needsSummary) || await shouldSkipConversation(file, true, pause))
                            continue;
                        exchanges = await parseConversation(file, project, file);
                        if (needsSummary) {
                            pending.push(summaries.write(file, exchanges).then(() => { }).catch(error => {
                                console.error('Summary failed', file, error);
                            }));
                            if (pending.length >= concurrency)
                                await Promise.all(pending.splice(0));
                        }
                        if (!needsIndex)
                            continue;
                    }
                    catch (error) {
                        if (error instanceof LockLostError)
                            throw error;
                        console.error('Skipped', file, error);
                        continue;
                    }
                    if (!loaded) {
                        await initEmbeddings();
                        loaded = true;
                    }
                    const counts = await indexFile(db, file, exchanges, change === 'append', generateExchangeEmbeddings, pause);
                    skipped += counts.skipped;
                    indexed += counts.indexed;
                    processed++;
                    if (sessionId || (maxConversations && processed >= maxConversations))
                        return;
                }
            }
        }
    }
    finally {
        await Promise.all(pending);
        db.close();
        if (skipped)
            console.log(`Skipped ${skipped} oversize exchange(s)`);
        console.log(`Indexing complete! Conversations: ${processed}, Exchanges: ${indexed}`);
    }
}
export function indexSession(sessionId, concurrency = 1, noSummaries = false, pause = () => breathe()) {
    return indexConversations(undefined, 1, concurrency, noSummaries, sessionId, pause);
}
export function indexUnprocessed(concurrency = 1, noSummaries = false, pause = () => breathe()) {
    return indexConversations(undefined, undefined, concurrency, noSummaries, undefined, pause);
}
