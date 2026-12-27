import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { StringDecoder } from 'string_decoder';
import { SUMMARIZER_CONTEXT_MARKER } from './constants.js';
import { getExcludedProjects, findJsonlFiles, statIfExists } from './paths.js';
import { SummaryBatch, shouldQueueForSummary } from './summary-sentinel.js';
import { breathe, LockLostError } from './file-lock.js';
import { getMaxMessageBytes } from './message-size.js';
import { copyIfNewer } from './archive.js';
const EXCLUSION_MARKERS = [
    '<INSTRUCTIONS-TO-EPISODIC-MEMORY>DO NOT INDEX THIS CHAT</INSTRUCTIONS-TO-EPISODIC-MEMORY>',
    'Only use NO_INSIGHTS_FOUND',
    SUMMARIZER_CONTEXT_MARKER,
];
const MARKER_SCAN_CHUNK_BYTES = 1 << 20; // 1 MiB
/**
 * Stream and scan for any exclusion marker, carrying an overlap between
 * chunks so a marker split across a boundary is still found. A single
 * fs.readFileSync(path, 'utf-8') throws ERR_STRING_TOO_LONG above Node's
 * ~512 MB max string length; the old catch returned false (fail OPEN),
 * silently indexing a file whose DO NOT INDEX marker we never read (#152).
 * Streaming confirms cleanliness at any size, and a real read error now
 * fails CLOSED (skip) rather than open.
 */
export async function shouldSkipConversation(filePath, clearPending = false, pause = () => breathe()) {
    try {
        const skip = await hasExclusionMarker(filePath, pause);
        if (skip && clearPending && fs.existsSync(filePath + '.pending'))
            fs.unlinkSync(filePath + '.pending');
        return skip;
    }
    catch (error) {
        if (error instanceof LockLostError)
            throw error;
        return true; // fail closed (#152)
    }
}
/** Throws when the file can't be read: that says nothing about the marker. */
async function hasExclusionMarker(filePath, pause) {
    const maxMarkerLen = Math.max(...EXCLUSION_MARKERS.map(m => m.length));
    const fd = fs.openSync(filePath, 'r');
    try {
        const buf = Buffer.allocUnsafe(MARKER_SCAN_CHUNK_BYTES);
        const decoder = new StringDecoder('utf8');
        let carry = '';
        let bytesRead;
        let chunks = 0;
        while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
            const window = carry + decoder.write(buf.subarray(0, bytesRead));
            if (EXCLUSION_MARKERS.some(marker => window.includes(marker)))
                return true;
            carry = window.slice(Math.max(0, window.length - (maxMarkerLen - 1)));
            if (++chunks % 16 === 0)
                await pause();
        }
        const tail = carry + decoder.end();
        return EXCLUSION_MARKERS.some(marker => tail.includes(marker));
    }
    finally {
        try {
            fs.closeSync(fd);
        }
        catch { }
    }
}
/**
 * True when a transcript contains at least one message line in any supported
 * harness format. Summarizer-spawned Agent SDK sessions materialize as
 * message-less stub files (a single {"type":"ai-title"} line) that defeat the
 * marker-based exclusion above and would otherwise re-enter the sync queue on
 * every run — one new stub per summary generated. A transcript that has no
 * messages *yet* (a session that just started) is skipped this run and picked
 * up on a later sync once it has content, since its mtime keeps advancing.
 */
async function hasConversationContent(filePath) {
    const input = fs.createReadStream(filePath);
    try {
        // Line by line: the first message is near the start, however long the file is.
        for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
            if (!line.trim())
                continue;
            try {
                const parsed = JSON.parse(line);
                // Claude: {type: "user"|"assistant", message: {...}}
                if ((parsed.type === 'user' || parsed.type === 'assistant') && parsed.message) {
                    return true;
                }
                // Codex: {type: "response_item"|..., payload: {...}}
                if (parsed.payload) {
                    return true;
                }
                // Cursor: {role: "user"|"assistant", message: {...}}
                if (parsed.role && parsed.message) {
                    return true;
                }
                // opencode: {type: "opencode_message", message: {...}, parts: [...]}.
                // The message line has no top-level `role` and its `type` is neither
                // user nor assistant, so without this branch #113's pre-copy guard would
                // skip every opencode transcript before it is copied/indexed/summarized.
                if (parsed.type === 'opencode_message' && parsed.message) {
                    return true;
                }
                // OMP: {type: "message", message: {role, content}, id, parentId}.
                // A session-header-only file has no message lines and is still skipped.
                if (parsed.type === 'message' && parsed.message && parsed.message.role) {
                    return true;
                }
            }
            catch {
                continue;
            }
        }
        return false;
    }
    catch {
        // If we can't read the file, let the normal pipeline handle it
        return true;
    }
    finally {
        input.destroy(); // leaving the loop early only pauses it
    }
}
/**
 * Derive sync options from the process environment.
 *
 * `EPISODIC_MEMORY_SKIP_SUMMARIES=1` turns the summarization pass off.
 * Only the exact string '1' enables the switch — unset, '0', 'true',
 * and anything else leave summarization on, so a stray value can't
 * silently disable a feature the user still expects.
 *
 * Why anyone wants this: summaries are display-only. search.ts reads
 * the `-summary.txt` sidecar solely to decorate result output; summary
 * text is never embedded and never searched, so skipping it leaves
 * recall untouched.
 */
export function buildSyncOptionsFromEnv(env) {
    return { skipSummaries: env.EPISODIC_MEMORY_SKIP_SUMMARIES === '1' };
}
export function extractSessionIdFromPath(filePath) {
    // Extract session ID from Claude filename or Codex rollout filename.
    const basename = path.basename(filePath, '.jsonl');
    const uuidPattern = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/ig;
    const matches = basename.match(uuidPattern);
    if (matches && matches.length > 0) {
        return matches[matches.length - 1];
    }
    return null;
}
export async function syncConversations(sourceDir, destDir, options = {}) {
    const result = {
        copied: 0,
        skipped: 0,
        indexed: 0,
        summarized: 0,
        errors: []
    };
    const pause = options.pause ?? breathe;
    // Ensure source directory exists
    if (!fs.existsSync(sourceDir)) {
        return result;
    }
    // Collect files to index and summarize
    const filesToIndex = new Map();
    const filesToSummarize = [];
    // Walk source directory
    const projects = fs.readdirSync(sourceDir);
    const excludedProjects = getExcludedProjects();
    const excludedDirSet = new Set(excludedProjects);
    for (const project of projects) {
        if (excludedProjects.includes(project)) {
            console.log("\nSkipping excluded project: " + project);
            continue;
        }
        const projectPath = path.join(sourceDir, project);
        const stat = statIfExists(projectPath);
        if (!stat?.isDirectory())
            continue;
        const files = findJsonlFiles(projectPath, excludedDirSet);
        for (const file of files) {
            const srcFile = path.join(projectPath, file);
            const destFile = path.join(destDir, project, file);
            await pause();
            try {
                // Skip message-less transcripts (summarizer-spawned stubs, sessions
                // that haven't produced content yet) before they enter the archive.
                if (!fs.existsSync(destFile) && !(await hasConversationContent(srcFile))) {
                    result.skipped++;
                    continue;
                }
                const change = await copyIfNewer(srcFile, destFile, pause);
                if (change !== 'same')
                    result.copied++;
                else
                    result.skipped++;
                const needsIndex = !options.skipIndex && (change !== 'same' || fs.existsSync(destFile + '.pending'));
                const needsSummary = !options.skipSummaries && shouldQueueForSummary(destFile.replace(/\.jsonl$/, '-summary.txt'));
                if (needsIndex && await shouldSkipConversation(destFile, true, pause))
                    continue;
                if (needsIndex)
                    filesToIndex.set(destFile, change === 'append');
                if (needsSummary)
                    filesToSummarize.push(destFile);
            }
            catch (error) {
                if (error instanceof LockLostError)
                    throw error;
                result.errors.push({
                    file: srcFile,
                    error: error instanceof Error ? error.message : String(error)
                });
            }
        }
    }
    // Index copied files (unless skipIndex is set)
    if (!options.skipIndex && filesToIndex.size > 0) {
        const { parseConversation } = await import('./parser.js');
        // Load the embedding backend first. It can fail on hosts where sharp's
        // native binding (pulled in transitively by @huggingface/transformers)
        // can't dlopen libvips (#135). That must not abort the whole sync — copying
        // has already happened and summaries still need to run — so surface a
        // clear, actionable error and skip semantic indexing for this run instead
        // of throwing out of syncConversations (which would crash the SessionStart
        // hook that invokes it).
        let embeddings = null;
        try {
            embeddings = await import('./embeddings.js');
            await embeddings.initEmbeddings();
        }
        catch (error) {
            embeddings = null;
            result.errors.push({
                file: '(embeddings)',
                error: `Semantic indexing skipped — embedding backend unavailable: ${error instanceof Error ? error.message : String(error)}`,
            });
            console.error('episodic-memory: embedding backend failed to load; skipping semantic ' +
                'indexing this run (copying and summaries still run). See the error above.');
        }
        if (embeddings) {
            const { initDatabase } = await import('./db.js');
            const { generateExchangeEmbeddings } = embeddings;
            const db = initDatabase();
            const maxMessageBytes = getMaxMessageBytes();
            let oversizeSkipped = 0;
            const { indexFile } = await import('./index-file.js');
            for (const [file, append] of filesToIndex) {
                await pause();
                try {
                    const project = path.relative(destDir, file).split(path.sep)[0];
                    const exchanges = await parseConversation(file, project, file);
                    const counts = await indexFile(db, file, exchanges, append, generateExchangeEmbeddings, pause);
                    oversizeSkipped += counts.skipped;
                    result.indexed++;
                }
                catch (error) {
                    if (error instanceof LockLostError)
                        throw error;
                    result.errors.push({
                        file,
                        error: error instanceof Error ? error.message : String(error)
                    });
                }
            }
            if (oversizeSkipped > 0) {
                console.log(`  Skipped ${oversizeSkipped} oversize exchange(s) (> ${maxMessageBytes} bytes; set EPISODIC_MEMORY_MAX_MESSAGE_BYTES to change) — likely embedded-transcript payloads (#139)`);
            }
            db.close();
        }
    }
    // Generate summaries for files that need them
    if (!options.skipSummaries && filesToSummarize.length > 0) {
        const { parseConversation } = await import('./parser.js');
        const batch = options.batch ?? new SummaryBatch(destDir, pause);
        const stopAfter = batch.calls + (options.summaryLimit ?? 10);
        for (const file of filesToSummarize) {
            if (batch.stopped || batch.calls >= stopAfter)
                break;
            await pause();
            try {
                // Looked for only here, not for the whole backlog in every sync, and remembered.
                if (!filesToIndex.has(file) && await hasExclusionMarker(file, pause)) {
                    batch.exclude(file);
                    continue;
                }
                const project = path.relative(destDir, file).split(path.sep)[0];
                const exchanges = await parseConversation(file, project, file);
                if (await batch.write(file, exchanges))
                    result.summarized++;
            }
            catch (error) {
                if (error instanceof LockLostError)
                    throw error;
                result.errors.push({ file, error: 'Summary generation failed: ' + String(error) });
            }
        }
    }
    return result;
}
