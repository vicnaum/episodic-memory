#!/usr/bin/env node
import { verifyIndex, repairIndex } from './verify.js';
import { indexSession, indexUnprocessed, indexConversations } from './indexer.js';
import { initDatabase } from './db.js';
import { getDbPath, getArchiveDir, getIndexDir, statIfExists } from './paths.js';
import { generateEmbedding } from './embeddings.js';
import { countStale, getMigrationLockPath, runMigrationBatch, upgradeSearchIndex } from './embedding-migration.js';
import fs from 'fs';
import path from 'path';
import { getSyncLockPath } from './logging.js';
import { acquireFileLock, breathe, LockLostError, readLockHolder, releaseFileLock } from './file-lock.js';
const command = process.argv[2];
// Before the lock and the database: asking about a command must never start it.
if (process.argv.slice(2).some(arg => arg === '--help' || arg === '-h')) {
    console.log('Commands and options: episodic-memory index --help');
    process.exit(0);
}
// Serialize the whole CLI with `sync-cli`: every command can initialize or
// migrate the database, and rebuild also deletes the database and summaries.
// upgrade-search runs for hours next to the syncs, so it has only the migration lock; compact and
// rebuild replace whole tables or the file and need both.
const migrationLockPath = getMigrationLockPath(getIndexDir());
const syncLockPath = command === 'upgrade-search' ? migrationLockPath + '.command' : getSyncLockPath();
const syncLock = acquireFileLock(syncLockPath);
if (!syncLock) {
    const holder = readLockHolder(syncLockPath);
    const holderLabel = holder !== null ? `pid ${holder}` : 'another process';
    // stderr keeps this out of stdout consumers; status 0 so hooks don't fail.
    console.error(`episodic-memory: ${command === 'upgrade-search' ? command : 'sync'} already running (${holderLabel}); skipping`);
    process.exit(0);
}
const migrationLock = command === 'compact' || command === 'rebuild' ? acquireFileLock(migrationLockPath) : undefined;
if (migrationLock === null) {
    releaseFileLock(syncLock);
    console.error('episodic-memory: the search index is being updated; try again when that has ended');
    process.exit(1);
}
const releaseSyncLockOnce = () => {
    if (releaseSyncLockOnce.done)
        return;
    releaseSyncLockOnce.done = true;
    if (migrationLock)
        releaseFileLock(migrationLock);
    releaseFileLock(syncLock);
};
process.on('exit', releaseSyncLockOnce);
process.on('SIGINT', () => { releaseSyncLockOnce(); process.exit(130); });
process.on('SIGTERM', () => { releaseSyncLockOnce(); process.exit(143); });
process.on('SIGHUP', () => { releaseSyncLockOnce(); process.exit(129); });
// Parse --concurrency flag from remaining args
function getConcurrency() {
    const concurrencyIndex = process.argv.findIndex(arg => arg === '--concurrency' || arg === '-c');
    if (concurrencyIndex !== -1 && process.argv[concurrencyIndex + 1]) {
        const value = parseInt(process.argv[concurrencyIndex + 1], 10);
        if (value >= 1 && value <= 16)
            return value;
    }
    return 1; // default
}
// Parse --no-summaries flag
function getNoSummaries() {
    return process.argv.includes('--no-summaries');
}
const concurrency = getConcurrency();
const noSummaries = getNoSummaries();
const pause = () => breathe(syncLock);
/** Switch the piece and keyword index on for an existing database and fill it. Stopped, it goes on next time. */
async function upgradeSearch() {
    const db = initDatabase();
    try {
        console.log('Adding every text to the keyword index...');
        const wait = async () => {
            if (!waiting)
                console.log('A sync is updating the index right now; waiting for it...');
            waiting = true;
            await new Promise(resolve => setTimeout(resolve, 2000));
        };
        let waiting = false;
        while (!await upgradeSearchIndex(db, getIndexDir(), pause))
            await wait();
        for (let left = countStale(db); left; left = countStale(db)) {
            // In portions, so that the migration lock is never held for hours.
            if (await runMigrationBatch(db, getIndexDir(), 2000, generateEmbedding, pause) === null)
                await wait();
            else
                console.log(`${new Date().toLocaleTimeString()}: ${countStale(db)} exchanges left`);
        }
        console.log('The search index is complete.');
    }
    finally {
        db.close();
    }
}
async function main() {
    try {
        switch (command) {
            case 'index-session':
                const sessionId = process.argv[3];
                if (!sessionId) {
                    console.error('Usage: index-cli index-session <session-id>');
                    process.exit(1);
                }
                await indexSession(sessionId, concurrency, noSummaries, pause);
                break;
            case 'index-cleanup':
                await indexUnprocessed(concurrency, noSummaries, pause);
                break;
            case 'compact':
                const { compactDatabase } = await import('./compact.js');
                compactDatabase();
                break;
            case 'upgrade-search':
                await upgradeSearch();
                break;
            case 'verify':
                console.log('Verifying conversation index...');
                const issues = await verifyIndex();
                console.log('\n=== Verification Results ===');
                console.log(`Missing summaries: ${issues.missing.length}`);
                console.log(`Orphaned entries: ${issues.orphaned.length}`);
                console.log(`Outdated files: ${issues.outdated.length}`);
                console.log(`Corrupted files: ${issues.corrupted.length}`);
                console.log(`Not in index: ${issues.unindexed.length}`);
                if (issues.missing.length > 0) {
                    console.log('\nMissing summaries:');
                    issues.missing.forEach(m => console.log(`  ${m.path}`));
                }
                if (issues.missing.length + issues.orphaned.length + issues.outdated.length + issues.corrupted.length + issues.unindexed.length > 0) {
                    console.log('\nRun with --repair to fix these issues.');
                    process.exit(1);
                }
                else {
                    console.log('\n✅ Index is healthy!');
                }
                break;
            case 'repair':
                console.log('Verifying conversation index...');
                const repairIssues = await verifyIndex();
                if (repairIssues.missing.length + repairIssues.orphaned.length + repairIssues.outdated.length > 0) {
                    await repairIndex(repairIssues);
                }
                else {
                    console.log('✅ No issues to repair!');
                }
                break;
            case 'rebuild':
                console.log('Rebuilding entire index...');
                // Delete database
                const dbPath = getDbPath();
                if (fs.existsSync(dbPath)) {
                    fs.unlinkSync(dbPath);
                    console.log('Deleted existing database');
                }
                // Delete all summary files
                const archiveDir = getArchiveDir();
                if (fs.existsSync(archiveDir)) {
                    const projects = fs.readdirSync(archiveDir);
                    for (const project of projects) {
                        const projectPath = path.join(archiveDir, project);
                        if (!statIfExists(projectPath)?.isDirectory())
                            continue;
                        const summaries = fs.readdirSync(projectPath).filter(f => f.endsWith('-summary.txt'));
                        for (const summary of summaries) {
                            fs.unlinkSync(path.join(projectPath, summary));
                        }
                    }
                    console.log('Deleted all summary files');
                }
                // Re-index everything
                console.log('Re-indexing all conversations...');
                await indexConversations(undefined, undefined, concurrency, noSummaries, undefined, pause);
                break;
            case 'index-all':
            default:
                await indexConversations(undefined, undefined, concurrency, noSummaries, undefined, pause);
                break;
        }
    }
    catch (error) {
        if (error instanceof LockLostError) {
            console.error('episodic-memory: another sync took over; this run stops');
            process.exit(0);
        }
        console.error('Error:', error);
        process.exit(1);
    }
}
main();
