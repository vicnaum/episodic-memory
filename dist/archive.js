import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { cloneOrCopyFile } from './clone-file.js';
import { breathe } from './file-lock.js';
const CHUNK = 256 * 1024;
const PAUSE_EVERY = 64; // chunks, 16 MB
async function prefix(old, next, pause) {
    const size = fs.statSync(old).size;
    if (size > fs.statSync(next).size)
        return false;
    const a = fs.openSync(old, 'r');
    try {
        const b = fs.openSync(next, 'r');
        try {
            const left = Buffer.allocUnsafe(CHUNK);
            const right = Buffer.allocUnsafe(left.length);
            for (let pos = 0; pos < size; pos += left.length) {
                if (pos / CHUNK % PAUSE_EVERY === PAUSE_EVERY - 1)
                    await pause();
                const n = Math.min(left.length, size - pos);
                if (fs.readSync(a, left, 0, n, pos) !== n || fs.readSync(b, right, 0, n, pos) !== n ||
                    !left.subarray(0, n).equals(right.subarray(0, n)))
                    return false;
            }
            return true;
        }
        finally {
            fs.closeSync(b);
        }
    }
    finally {
        fs.closeSync(a);
    }
}
export async function copyIfNewer(src, dest, pause = breathe) {
    const before = fs.statSync(src);
    const old = fs.statSync(dest, { throwIfNoEntry: false });
    if (old && old.size === before.size && Math.abs(old.mtimeMs - before.mtimeMs) < 1 &&
        before.ctimeMs <= old.ctimeMs)
        return 'same';
    if (old && old.size === before.size && await prefix(dest, src, pause)) {
        const after = fs.statSync(src);
        if (after.ino !== before.ino || after.ctimeMs !== before.ctimeMs) {
            throw new Error('Transcript changed during comparison');
        }
        fs.utimesSync(dest, before.atimeMs / 1000, Math.ceil(before.mtimeMs) / 1000);
        return 'same';
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const temp = dest + '.tmp.' + randomUUID();
    try {
        cloneOrCopyFile(src, temp);
        const after = fs.statSync(src);
        if (before.ino !== after.ino || before.ctimeMs !== after.ctimeMs ||
            before.size !== fs.statSync(temp).size)
            throw new Error('Transcript changed while copying');
        fs.utimesSync(temp, before.atimeMs / 1000, Math.ceil(before.mtimeMs) / 1000);
        const append = old && await prefix(dest, temp, pause);
        if (old && !append) {
            // Preserve the old inode before atomic replacement. Never overwrite it in place.
            fs.linkSync(dest, dest + '.previous.' + randomUUID());
        }
        const pending = dest + '.pending';
        const incremental = append && !fs.existsSync(pending);
        fs.writeFileSync(pending, '');
        try {
            fs.renameSync(temp, dest);
        }
        catch (error) {
            // A new path can be published with an exclusive link. Never truncate an old inode.
            if (old)
                throw error;
            fs.linkSync(temp, dest);
        }
        return incremental ? 'append' : 'replace';
    }
    finally {
        if (fs.existsSync(temp))
            fs.unlinkSync(temp);
    }
}
