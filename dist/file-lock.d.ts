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
export interface FileLockHandle {
    path: string;
    release: () => void;
    inode?: number;
    lost: boolean;
}
/** Another process has the lock now: stop, it does the rest. */
export declare class LockLostError extends Error {
    constructor();
}
/** Even a living holder loses the lock after this long without a sign of life: it hangs. */
export declare const MAX_HOLD_MS: number;
/** When a process started, or null if it doesn't run, or undefined if that can't be told. */
export type ProcessStart = (pid: number) => number | null | undefined;
export declare function acquireFileLock(lockPath: string, startOf?: ProcessStart): FileLockHandle | null;
/** The lock directory is gone or another process's, or could not be renewed. */
export declare function lockLost(handle: FileLockHandle): boolean;
/**
 * For long loops: lets timers run, so that the lock is renewed, and throws LockLostError once it is lost.
 */
export declare function breathe(handle?: FileLockHandle): Promise<void>;
export declare function releaseFileLock(handle: FileLockHandle): void;
/**
 * Read the recorded holder PID from a lock file's diagnostic content.
 * Returns null if the file doesn't exist or doesn't contain a valid PID.
 * The PID is informational only — the real mutex lives in `<lockPath>.lock/`.
 */
export declare function readLockHolder(lockPath: string): number | null;
