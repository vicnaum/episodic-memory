/**
 * File-based exclusive locks. Thin wrapper around the `proper-lockfile`
 * package, which uses an atomic mkdir + mtime-heartbeat protocol that is
 * race-free under concurrent stale-stealers — the failure mode that pure
 * "openSync(wx) + PID file" implementations cannot fully close without
 * advisory locking (flock/fcntl).
 *
 * Used by long-running background work that must not run more than once at a
 * time on a given machine: the embedding migration (#73) and
 * `sync --background` (#97).
 *
 * On disk for a held lock at `<lockPath>`:
 *   <lockPath>             — the holder: its PID, and below it when it started and when it took the lock
 *   <lockPath>.lock/       — proper-lockfile's mutex directory (mkdir-atomic)
 *
 * Stale recovery is mtime-based with a 10-minute threshold: if the holder
 * crashed without releasing, the .lock/ directory's mtime stops advancing,
 * and a contender past the threshold steals it atomically. The mtime also stops
 * when a holder is alive but too busy to run its timer, so a holder that still
 * runs keeps the lock, up to MAX_HOLD_MS. The protocol's
 * atomicity guarantee is the package's contract — see proper-lockfile's
 * README for the underlying analysis (the same approach used by npm itself).
 *
 * Error policy:
 *   - `null` means lock contention.
 *   - Unexpected I/O errors (EACCES, ENOSPC, EMFILE, etc.) are thrown so
 *     callers can surface disk problems rather than mask them as "locked".
 */

import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import * as lockfile from 'proper-lockfile';

export interface FileLockHandle {
  path: string;
  release: () => void;
  inode?: number; // of the .lock directory: whoever takes the lock over makes a new one
  lost: boolean;
}

/** Another process has the lock now: stop, it does the rest. */
export class LockLostError extends Error {
  constructor() {
    super('another process took over the lock');
    this.name = 'LockLostError';
  }
}

/**
 * Default stale threshold for the underlying proper-lockfile mtime heartbeat.
 * 10 minutes is well above the longest expected sync (a few minutes for a
 * cold start with hundreds of pending summaries) and the longest expected
 * embedding migration batch (seconds).
 */
const DEFAULT_STALE_MS = 10 * 60 * 1000;

/** Even a living holder loses the lock after this long without a sign of life: it hangs. */
export const MAX_HOLD_MS = 4 * 60 * 60 * 1000;

/** When a process started, or null if it doesn't run, or undefined if that can't be told. */
export type ProcessStart = (pid: number) => number | null | undefined;

const processStart: ProcessStart = pid => {
  try {
    process.kill(pid, 0);
  } catch (err: any) {
    if (err.code === 'ESRCH') return null;
  }
  try {
    const text = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)],
      { encoding: 'utf-8', timeout: 5000, env: { ...process.env, LC_ALL: 'C' }, windowsHide: true }).trim();
    return Date.parse(text) || undefined;
  } catch {
    return undefined;
  }
};

/** True when the recorded holder still runs and may keep a lock it was too busy to renew. */
function holderKeepsLock(lockPath: string, startOf: ProcessStart): boolean {
  let renewed: number, written: number, lines: string[];
  try {
    renewed = fs.statSync(`${lockPath}.lock`).mtimeMs;
    written = fs.statSync(lockPath).mtimeMs;
    lines = fs.readFileSync(lockPath, 'utf-8').split('\n');
  } catch {
    return false;
  }
  if (Date.now() - renewed < DEFAULT_STALE_MS) return false;   // proper-lockfile refuses by itself
  const [pid, started, taken] = lines.map(Number);
  if (!(pid > 0) || Date.now() - (taken || written) > MAX_HOLD_MS) return false;
  const running = startOf(pid);
  if (running === null) return false;
  // PIDs get reused. Both times are rough (ps knows whole seconds, a busy Mac starts slowly).
  return !(running && started) || Math.abs(running - started) < 60_000;
}

export function acquireFileLock(lockPath: string, startOf: ProcessStart = processStart): FileLockHandle | null {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  // proper-lockfile expects the target path to exist. Touch it if missing —
  // 'a' (append, create if missing) leaves any existing PID intact.
  try {
    fs.closeSync(fs.openSync(lockPath, 'a'));
  } catch (err: any) {
    throw err;
  }

  if (holderKeepsLock(lockPath, startOf)) return null;

  const started = Math.round(Date.now() - process.uptime() * 1000);
  const handle: FileLockHandle = { path: lockPath, release: () => {}, lost: false };
  try {
    handle.release = lockfile.lockSync(lockPath, {
      realpath: false,
      retries: 0,
      stale: DEFAULT_STALE_MS,
      onCompromised: () => { handle.lost = true; },   // the default throws from a timer
      // The library removes the directory on release and once more when the process exits, without asking
      // whose it is by then. Until the lock is ours it removes a stale one, which is fine.
      fs: { ...fs, rmdirSync: (dir: fs.PathLike) => {
        if (handle.inode === undefined || !lockLost(handle)) fs.rmdirSync(dir);
      } },
    });
    handle.inode = fs.statSync(`${lockPath}.lock`).ino;
  } catch (err: any) {
    if (err.code === 'ELOCKED') return null;
    throw err;
  }

  // Hold acquired. Record who holds it. Best-effort — the mutex itself lives in .lock/.
  try {
    fs.writeFileSync(lockPath, [process.pid, started, Date.now()].join('\n'), 'utf-8');
  } catch {}

  return handle;
}

/** The lock directory is gone or another process's, or could not be renewed. */
export function lockLost(handle: FileLockHandle): boolean {
  if (!handle.lost) {
    try {
      handle.lost = fs.statSync(`${handle.path}.lock`).ino !== handle.inode;
    } catch (err: any) {
      if (err.code !== 'ENOENT') return true;   // can't tell whose it is: write nothing, remove nothing
      handle.lost = true;
    }
  }
  return handle.lost;
}

/**
 * For long loops: lets timers run, so that the lock is renewed, and throws LockLostError once it is lost.
 */
export async function breathe(handle?: FileLockHandle): Promise<void> {
  await new Promise(resolve => setImmediate(resolve));
  if (handle && lockLost(handle)) throw new LockLostError();
}

export function releaseFileLock(handle: FileLockHandle): void {
  if (lockLost(handle)) return;   // both files belong to the new holder
  // The record first, while the lock is still ours: right after the release it can be the next holder's.
  try { fs.unlinkSync(handle.path); } catch {}
  try { handle.release(); } catch {}
}

/**
 * Read the recorded holder PID from a lock file's diagnostic content.
 * Returns null if the file doesn't exist or doesn't contain a valid PID.
 * The PID is informational only — the real mutex lives in `<lockPath>.lock/`.
 */
export function readLockHolder(lockPath: string): number | null {
  try {
    const pid = parseInt(fs.readFileSync(lockPath, 'utf-8').trim(), 10);
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}
