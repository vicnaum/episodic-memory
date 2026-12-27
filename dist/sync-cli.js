import { SummaryBatch } from './summary-sentinel.js';
import { buildSyncOptionsFromEnv, syncConversations } from './sync.js';
import { getArchiveDir, getConversationSourceDirs, getIndexDir, } from './paths.js';
import { shouldSkipReentrantSync } from './summarizer.js';
import { initDatabase } from './db.js';
import { generateEmbedding, initEmbeddings } from './embeddings.js';
import { countStale, hasPiecesPerExchange, runMigrationBatch, upgradeSearchIndex } from './embedding-migration.js';
import { keywordsComplete, searchIndexOn } from './search-index.js';
import { exportOpencodeSessions } from './opencode-sync.js';
import { spawn } from 'child_process';
import fs from 'fs';
import { formatLogLine, getSyncLogPath, getSyncLockPath } from './logging.js';
import { acquireFileLock, breathe, LockLostError, MAX_HOLD_MS, readLockHolder, releaseFileLock } from './file-lock.js';
const args = process.argv.slice(2);
// Reentrancy guard (#87): if this sync was triggered by a SessionStart hook
// inside a Claude subprocess that the summarizer just spawned, exit silently.
// Without this, summarization spawns a Claude subprocess which fires
// SessionStart which runs sync which spawns more summarization — cascading
// fanout that pegs CPU and burns API quota.
if (shouldSkipReentrantSync()) {
    // stderr keeps the message out of any stdout consumers (e.g., MCP)
    // while still being visible in hook logs.
    console.error('episodic-memory: skipping sync inside summarizer-spawned subprocess (#87)');
    process.exit(0);
}
// Auto-sync off switch (#163): EPISODIC_MEMORY_DISABLE_AUTO_SYNC=1 stops the
// hook-launched background sync entirely, for users who want indexing paused
// without uninstalling. Only the exact string '1' enables it. It intentionally
// gates ONLY the --background (hook/auto) path so an explicit foreground
// `episodic-memory sync` a user runs by hand still works. Complements #159's
// EPISODIC_MEMORY_SKIP_SUMMARIES, which only skips the summary pass.
if (process.env.EPISODIC_MEMORY_DISABLE_AUTO_SYNC === '1' && args.includes('--background')) {
    console.error('episodic-memory: auto-sync disabled via EPISODIC_MEMORY_DISABLE_AUTO_SYNC=1; skipping background sync (#163)');
    process.exit(0);
}
if (args.includes('--help') || args.includes('-h')) {
    console.log(`
Usage: episodic-memory sync [--background] [--only claude|codex|opencode] [--summary-limit N]

Sync conversations from Claude Code, Codex, and opencode transcript sources to archive and index them.

This command:
1. Exports opencode sessions from its SQLite database when available
2. Copies new or updated .jsonl files to conversation archive
3. Generates embeddings for semantic search
4. Updates the search index

Only processes files that are new or have been modified since last sync.
Safe to run multiple times - subsequent runs are fast no-ops.

OPTIONS:
  --background        Run sync in background (for hooks, returns immediately)
  --only <harness>    Limit sync to claude, codex, or opencode
  --summary-limit N   Max summaries to generate per source this run (default: 10)

EXAMPLES:
  # Sync all new conversations
  episodic-memory sync

  # Sync in background (for hooks)
  episodic-memory sync --background

  # Sync only opencode conversations
  episodic-memory sync --only opencode

  # Use in Claude Code hook
  # In .claude/hooks/session-end:
  episodic-memory sync --background
`);
    process.exit(0);
}
// Check if running in background mode
const isBackground = args.includes('--background');
function parseOnlyHarness() {
    const raw = (() => {
        const eq = args.find(arg => arg.startsWith('--only='));
        if (eq)
            return eq.slice('--only='.length);
        const idx = args.indexOf('--only');
        if (idx !== -1) {
            const value = args[idx + 1];
            if (!value || value.startsWith('--')) {
                console.error('Invalid --only value: expected claude, codex, or opencode.');
                process.exit(1);
            }
            return value;
        }
        return undefined;
    })();
    if (!raw)
        return undefined;
    const harnesses = raw.split(',').map(item => item.trim()).filter(Boolean);
    const valid = new Set(['claude', 'codex', 'opencode']);
    for (const harness of harnesses) {
        if (!valid.has(harness)) {
            console.error(`Invalid --only value: ${harness}. Expected claude, codex, or opencode.`);
            process.exit(1);
        }
    }
    return harnesses;
}
function parseSummaryLimit() {
    const raw = (() => {
        const eq = args.find(arg => arg.startsWith('--summary-limit='));
        if (eq)
            return eq.slice('--summary-limit='.length);
        const idx = args.indexOf('--summary-limit');
        if (idx !== -1) {
            const value = args[idx + 1];
            if (!value || value.startsWith('--')) {
                console.error('Invalid --summary-limit value: expected a non-negative integer.');
                process.exit(1);
            }
            return value;
        }
        return undefined;
    })();
    if (!raw)
        return undefined;
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isInteger(parsed) || parsed < 0) {
        console.error(`Invalid --summary-limit value: ${raw}. Expected a non-negative integer.`);
        process.exit(1);
    }
    return parsed;
}
const onlyHarnesses = parseOnlyHarness();
const summaryLimit = parseSummaryLimit();
// If background mode, fork the process and exit immediately
if (isBackground) {
    const filteredArgs = args.filter(arg => arg !== '--background');
    const logPath = getSyncLogPath();
    const logFd = fs.openSync(logPath, 'a');
    fs.writeSync(logFd, formatLogLine('info', `Starting background sync from pid ${process.pid}`));
    // Spawn a detached process
    const child = spawn(process.execPath, [
        process.argv[1], // This script
        ...filteredArgs
    ], {
        detached: true,
        windowsHide: true,
        stdio: ['ignore', logFd, logFd]
    });
    child.unref(); // Allow parent to exit
    console.log(`Sync started in background. Log: ${logPath}`);
    process.exit(0);
}
// Single-instance lock (#97). Independent SessionStart events from multiple
// Claude Code sessions each fire `sync --background`; without a lock they race
// the SQLite write path and pile up Claude subprocesses for summarization. On
// Windows the latter exhausts the desktop heap and crashes the workers with
// STATUS_DLL_INIT_FAILED. Acquire before the opencode export (#212): that export
// reads every row of opencode.db, so a worker that is about to skip must not
// reach it. Release on every exit.
const syncLockPath = getSyncLockPath();
const syncLock = acquireFileLock(syncLockPath);
if (!syncLock) {
    const holder = readLockHolder(syncLockPath);
    const holderLabel = holder !== null ? `pid ${holder}` : 'another process';
    console.error(`episodic-memory: sync already running (${holderLabel}); skipping`);
    process.exit(0);
}
const releaseSyncLockOnce = () => {
    if (releaseSyncLockOnce.done)
        return;
    releaseSyncLockOnce.done = true;
    releaseFileLock(syncLock);
};
process.on('exit', releaseSyncLockOnce);
// A sync that waits for something forever keeps renewing its lock, so it has to end itself.
setTimeout(() => {
    console.error(`episodic-memory: sync gave up after ${MAX_HOLD_MS / 3600_000} hours`);
    process.exit(1);
}, MAX_HOLD_MS).unref();
process.on('SIGINT', () => { releaseSyncLockOnce(); process.exit(130); });
process.on('SIGTERM', () => { releaseSyncLockOnce(); process.exit(143); });
process.on('SIGHUP', () => { releaseSyncLockOnce(); process.exit(129); });
// Before getConversationSourceDirs(): this export generates the opencode
// transcripts that call then discovers.
if (!onlyHarnesses || onlyHarnesses.includes('opencode')) {
    const opencodeExport = exportOpencodeSessions();
    if (opencodeExport.exported > 0 || opencodeExport.skipped > 0) {
        console.log(`opencode export: ${opencodeExport.exported} exported, ${opencodeExport.skipped} skipped`);
    }
    if (opencodeExport.errors.length > 0) {
        console.log(`opencode export errors: ${opencodeExport.errors.length}`);
        opencodeExport.errors.forEach(err => {
            const label = err.sessionId ? `session ${err.sessionId}` : 'database';
            console.log(`  ${label}: ${err.error}`);
        });
    }
}
const sourceDirs = getConversationSourceDirs(onlyHarnesses);
const destDir = getArchiveDir();
const syncOptions = buildSyncOptionsFromEnv(process.env);
if (sourceDirs.length === 0) {
    console.log('⚠️  No conversation source directories found.');
    console.log('  Checked: ~/.claude/projects, ~/.claude/transcripts, ~/.codex/sessions, and generated opencode transcripts');
    if (process.env.CLAUDE_CONFIG_DIR) {
        console.log(`  CLAUDE_CONFIG_DIR is set to: ${process.env.CLAUDE_CONFIG_DIR}`);
    }
    process.exit(0);
}
console.log('Syncing conversations...');
console.log(`Sources: ${sourceDirs.join(', ')}`);
console.log(`Destination: ${destDir}\n`);
async function syncAll() {
    const pause = () => breathe(syncLock);
    const batch = new SummaryBatch(destDir, pause);
    const totals = { copied: 0, skipped: 0, indexed: 0, summarized: 0, errors: [], sourcesWithSummaryWork: 0, totalNeedingSummaries: 0 };
    for (const sourceDir of sourceDirs) {
        const result = await syncConversations(sourceDir, destDir, { ...syncOptions, summaryLimit, batch, pause });
        totals.copied += result.copied;
        totals.skipped += result.skipped;
        totals.indexed += result.indexed;
        totals.summarized += result.summarized;
        totals.errors.push(...result.errors);
    }
    console.log(`\n✅ Sync complete!`);
    console.log(`  Copied: ${totals.copied}`);
    console.log(`  Skipped: ${totals.skipped}`);
    console.log(`  Indexed: ${totals.indexed}`);
    if (syncOptions.skipSummaries) {
        console.log('  Summaries: skipped (EPISODIC_MEMORY_SKIP_SUMMARIES=1)');
    }
    else {
        console.log(`  Summarized: ${totals.summarized}`);
    }
    if (totals.errors.length > 0) {
        console.log(`\n⚠️  Errors: ${totals.errors.length}`);
        totals.errors.forEach(err => console.log(`  ${err.file}: ${err.error}`));
        // Help diagnose silent summarization failures (#70)
        const summaryErrors = totals.errors.filter(e => e.error.startsWith('Summary generation failed'));
        if (summaryErrors.length > 0 && totals.summarized === 0) {
            console.log(`\n💡 All ${summaryErrors.length} summarization attempts failed.`);
            console.log(`  Check your API configuration (EPISODIC_MEMORY_API_BASE_URL / ANTHROPIC_API_KEY).`);
        }
    }
    // Then bring some exchanges up to date that are behind (old encoder, or stored by a process with an
    // older version). Lock-protected; if another process is already at it, this is a no-op.
    await runEmbeddingMigrationPhase(pause);
}
/** Pieces embedded per sync. */
const MIGRATION_BATCH_SIZE = parseInt(process.env.EPISODIC_MEMORY_MIGRATION_BATCH || '500', 10);
async function runEmbeddingMigrationPhase(pause) {
    const db = initDatabase();
    try {
        // Never switched on here for a database that has no pieces at all: that is `index --upgrade-search`.
        if (hasPiecesPerExchange(db) || (searchIndexOn(db) && !keywordsComplete(db))) {
            await upgradeSearchIndex(db, getIndexDir(), pause);
        }
        const stale = countStale(db);
        if (stale === 0)
            return;
        console.error(`\nepisodic-memory: ${stale} exchange(s) need newer search vectors - updating some of them now`);
        await initEmbeddings();
        const done = await runMigrationBatch(db, getIndexDir(), MIGRATION_BATCH_SIZE, generateEmbedding, pause);
        console.error(done === null ? 'episodic-memory: another process is updating them'
            : `episodic-memory: updated ${done}, ${countStale(db)} left for the next sync`);
    }
    catch (err) {
        if (err instanceof LockLostError)
            throw err;
        console.error('episodic-memory: migration phase error:', err instanceof Error ? err.message : err);
    }
    finally {
        db.close();
    }
}
syncAll().catch(error => {
    if (error instanceof LockLostError) {
        console.error('episodic-memory: another sync took over; this one stops');
        process.exit(0);
    }
    console.error('Error syncing:', error);
    process.exit(1);
});
