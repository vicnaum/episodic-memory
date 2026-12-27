import fs from 'fs';
import path from 'path';
import { createHash } from 'crypto';
import { breathe } from './file-lock.js';
export const ERROR_MARKER = '__ERRORED__';
export function formatErrorSentinel(error) {
    return ERROR_MARKER + '\n' + new Date().toISOString() + '\n' + String(error) + '\n';
}
export function isErroredSentinel(content) {
    return content.startsWith(ERROR_MARKER + '\n') ||
        content.trim() === 'Error: Unable to summarize conversation.';
}
export function hasRealSummary(file) {
    try {
        const text = fs.readFileSync(file, 'utf8');
        return !!text.trim() && !isErroredSentinel(text);
    }
    catch {
        return false;
    }
}
const quiet = 6 * 3600000;
const day = () => new Date().toISOString().slice(0, 10);
function stateFor(file) {
    try {
        return JSON.parse(fs.readFileSync(file + '.state', 'utf8'));
    }
    catch (error) {
        if (error.code !== 'ENOENT')
            throw error;
    }
}
function version(stat) {
    return [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join('/');
}
/** Size and modification time decide. Compressing or cloning a file gives it a new inode, not a new content. */
function sameContent(a, b) {
    const [[, sizeA, timeA], [, sizeB, timeB]] = [a, b].map(v => v.split('/').map(Number));
    return sizeA === sizeB && Math.abs(timeA - timeB) < 1;
}
export function shouldQueueForSummary(file) {
    const stat = fs.statSync(file.replace(/-summary\.txt$/, '.jsonl'));
    if (Date.now() - stat.mtimeMs < quiet)
        return false;
    const state = stateFor(file);
    if (state) {
        if (!sameContent(state.version, version(stat)))
            return true;
        if (state.empty || state.attempts >= 3 || (state.date === day() && state.attempts > 0))
            return false;
        return !!state.attempts || !hasRealSummary(file);
    }
    // Old notes have no version. Allow for timestamp rounding on archive copies.
    return !hasRealSummary(file) || stat.mtimeMs > fs.statSync(file).mtimeMs + 1000;
}
function publish(file, value) {
    const temp = file + '.tmp.' + process.pid;
    fs.writeFileSync(temp, value, { mode: 0o600 });
    fs.renameSync(temp, file);
}
// CLI writers hold the sync lock. Identical texts can still be in the same parallel batch.
export class SummaryBatch {
    root;
    pause;
    stopped = false;
    calls = 0;
    running = new Map();
    constructor(root, pause = breathe) {
        this.root = root;
        this.pause = pause;
    }
    /** A transcript that must not be summarized: not looked at again until it changes. */
    exclude(source) {
        const file = source.replace(/\.jsonl$/, '-summary.txt');
        const state = { version: version(fs.statSync(source)), attempts: 0, date: day(), empty: true };
        publish(file + '.state', JSON.stringify(state));
    }
    async write(source, exchanges) {
        const file = source.replace(/\.jsonl$/, '-summary.txt');
        if (this.stopped || !shouldQueueForSummary(file))
            return false;
        const current = version(fs.statSync(source));
        const prior = stateFor(file);
        const state = { version: current, attempts: 0, date: day() };
        const save = () => publish(file + '.state', JSON.stringify(state));
        if (!exchanges.length) {
            if (!fs.existsSync(file))
                publish(file, '');
            state.empty = true;
            save();
            return false;
        }
        const { formatConversationText, localSummary, summarizeConversation, stopsSummaryBatch } = await import('./summarizer.js');
        let text = localSummary(exchanges);
        if (text === undefined) {
            const hash = createHash('sha256').update(formatConversationText(exchanges)).digest('hex');
            const cache = path.join(this.root, '.summary-cache', hash);
            if (hasRealSummary(cache))
                text = fs.readFileSync(cache, 'utf8');
            else {
                if (this.stopped)
                    return false;
                let pending = this.running.get(hash);
                if (!pending) {
                    this.calls++;
                    pending = summarizeConversation(exchanges);
                    this.running.set(hash, pending);
                }
                try {
                    text = await pending;
                    if (!text.trim() || isErroredSentinel(text))
                        throw new Error('Invalid summary');
                }
                catch (error) {
                    await this.pause(); // the model took time: write only while the lock is still ours
                    if (stopsSummaryBatch(error))
                        this.stopped = true;
                    else {
                        state.attempts = (prior && sameContent(prior.version, current) ? prior.attempts : 0) + 1;
                        save();
                        if (!hasRealSummary(file))
                            publish(file, formatErrorSentinel(error));
                    }
                    throw error;
                }
                finally {
                    this.running.delete(hash);
                }
                await this.pause();
                fs.mkdirSync(path.dirname(cache), { recursive: true });
                publish(cache, text);
            }
        }
        if (version(fs.statSync(source)) !== current)
            throw new Error('Transcript changed during summary');
        publish(file, text);
        save();
        return true;
    }
}
