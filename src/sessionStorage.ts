import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
	SessionHistoryRecord,
	SessionHistoryStorageCallbacks,
} from 'remote-agent';
import type * as vscode from 'vscode';

export interface StoredSessionHistoryRecord extends SessionHistoryRecord {
	provider?: string;
}

interface LockFilePayload {
	windowId: string;
	pid: number;
	sessionId: string;
	acquiredAt: number;
}

const HEARTBEAT_INTERVAL_MS = 15_000;
const LOCK_STALE_MS = 60_000;
const SHORT_MUTEX_STALE_MS = 5_000;
const SHORT_MUTEX_WAIT_MS = 1_500;

function sanitizeFileKey(sessionId: string): string {
	// Keep readable prefix + short hash so arbitrary session IDs map safely to filenames
	const safe = sessionId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
	const hash = crypto.createHash('sha256').update(sessionId).digest('hex').slice(0, 12);
	return `${safe}_${hash}`;
}

function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) {
		return false;
	}
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		// EPERM means process exists but we don't have permission to signal it
		return code === 'EPERM';
	}
}

function sleepSync(ms: number): void {
	const arr = new Int32Array(new SharedArrayBuffer(4));
	Atomics.wait(arr, 0, 0, ms);
}

/**
 * Persists VS Code-opened Browser Copilot sessions in VS Code's `globalStorageUri`
 * and provides race-free cross-window locking:
 * - Session locks use atomic `O_CREAT|O_EXCL` (`wx`) lockfiles.
 * - Heartbeats update inode mtime via `utimesSync` (never truncating/rewriting lockfile contents).
 * - Stale-lock eviction is serialized by a short-lived atomic `.reclaim` mutex to prevent
 *   unlink TOCTOU races between windows.
 * - Session JSON read-modify-writes are serialized by a short-lived atomic `.wlock` mutex
 *   and committed via temp-file + atomic `renameSync`.
 */
export class VscodeSessionHistoryStore implements vscode.Disposable {
	public readonly windowId: string;

	private readonly sessionsDir: string;
	private readonly locksDir: string;
	private readonly ownedLocks = new Set<string>();
	private readonly heartbeatTimer: NodeJS.Timeout;
	private readonly exitHandler: () => void;
	private tmpSeq = 0;
	private disposed = false;

	constructor(
		globalStorageUri: vscode.Uri,
		private readonly log: (line: string) => void,
	) {
		this.windowId = crypto.randomUUID();
		const baseDir = globalStorageUri.fsPath;
		this.sessionsDir = path.join(baseDir, 'sessions');
		this.locksDir = path.join(baseDir, 'locks');
		this.ensureDirs();

		this.heartbeatTimer = setInterval(() => {
			this.refreshOwnedLocks();
		}, HEARTBEAT_INTERVAL_MS);
		this.heartbeatTimer.unref();

		this.exitHandler = () => {
			this.releaseAllOwnedLocksSync();
		};
		process.once('exit', this.exitHandler);
	}

	public toCallbacks(getProvider?: () => string): SessionHistoryStorageCallbacks {
		return {
			save: (record) => {
				const provider = getProvider?.().trim();
				this.save(provider ? { ...record, provider } : record);
			},
			loadAll: () => this.loadAll(),
			remove: (sessionId) => this.remove(sessionId),
			acquireLock: (sessionId) => this.acquireLock(sessionId),
			releaseLock: (sessionId) => this.releaseLock(sessionId),
			isLocked: (sessionId) => this.isLockedByOther(sessionId),
		};
	}

	public save(record: StoredSessionHistoryRecord): void {
		if (!record.sessionId) {
			return;
		}
		this.ensureDirs();
		const finalPath = this.sessionFilePath(record.sessionId);
		const writeMutexPath = `${this.lockFilePath(record.sessionId)}.wlock`;

		this.withShortMutex(writeMutexPath, () => {
			const tmpPath = `${finalPath}.${this.windowId}.${++this.tmpSeq}.tmp`;

			let merged: StoredSessionHistoryRecord = { ...record };
			try {
				if (fs.existsSync(finalPath)) {
					const existing = JSON.parse(fs.readFileSync(finalPath, 'utf8')) as Partial<StoredSessionHistoryRecord>;
					const resolvedProvider = record.provider?.trim() || existing.provider?.trim();
					merged = {
						...existing,
						...record,
						...(resolvedProvider ? { provider: resolvedProvider } : {}),
						// Preserve earlier createdAt if present
						createdAt: existing.createdAt && existing.createdAt > 0
							? Math.min(existing.createdAt, record.createdAt || existing.createdAt)
							: record.createdAt,
						// Keep existing non-empty title if incoming title is empty
						title: record.title?.trim() || existing.title?.trim() || '',
					};
				}
			} catch {
				// Overwrite corrupt file cleanly
			}

			try {
				fs.writeFileSync(tmpPath, JSON.stringify(merged, null, 2), 'utf8');
				fs.renameSync(tmpPath, finalPath);
			} catch (err) {
				try {
					if (fs.existsSync(tmpPath)) {
						fs.unlinkSync(tmpPath);
					}
				} catch {
					// Ignore cleanup error
				}
				this.log(`[SessionStorage] Failed to save ${record.sessionId}: ${err instanceof Error ? err.message : String(err)}`);
			}
		});
	}

	public loadAll(): StoredSessionHistoryRecord[] {
		this.ensureDirs();
		let entries: string[];
		try {
			entries = fs.readdirSync(this.sessionsDir);
		} catch {
			return [];
		}

		const records: StoredSessionHistoryRecord[] = [];
		for (const file of entries) {
			if (!file.endsWith('.json')) {
				continue;
			}
			try {
				const raw = fs.readFileSync(path.join(this.sessionsDir, file), 'utf8');
				const parsed = JSON.parse(raw) as Partial<StoredSessionHistoryRecord>;
				if (typeof parsed.sessionId === 'string' && parsed.sessionId) {
					records.push({
						sessionId: parsed.sessionId,
						title: typeof parsed.title === 'string' ? parsed.title : '',
						remoteHost: typeof parsed.remoteHost === 'string' ? parsed.remoteHost : '',
						remoteCwd: typeof parsed.remoteCwd === 'string' ? parsed.remoteCwd : '',
						...(typeof parsed.provider === 'string' && parsed.provider.trim()
							? { provider: parsed.provider.trim() }
							: {}),
						...(typeof parsed.modelId === 'string' ? { modelId: parsed.modelId } : {}),
						...(typeof parsed.effort === 'string' ? { effort: parsed.effort } : {}),
						createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : 0,
						updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
					});
				}
			} catch {
				// Ignore unreadable/corrupt file
			}
		}

		records.sort((a, b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt));
		return records;
	}

	public remove(sessionId: string): void {
		if (!sessionId) {
			return;
		}
		this.ensureDirs();
		const target = this.sessionFilePath(sessionId);
		const writeMutexPath = `${this.lockFilePath(sessionId)}.wlock`;
		this.withShortMutex(writeMutexPath, () => {
			try {
				if (fs.existsSync(target)) {
					fs.unlinkSync(target);
				}
			} catch {
				// Ignore
			}
		});
	}

	public acquireLock(sessionId: string): boolean {
		if (!sessionId) {
			return false;
		}
		this.ensureDirs();
		const lockPath = this.lockFilePath(sessionId);
		const reclaimMutexPath = `${lockPath}.reclaim`;

		for (let attempt = 0; attempt < 5; attempt++) {
			if (this.tryCreateLockFile(lockPath, sessionId)) {
				this.ownedLocks.add(sessionId);
				this.log(`[SessionLock] Acquired lock for ${sessionId}`);
				return true;
			}

			const existing = this.readLockPayload(lockPath);
			if (existing && existing.windowId === this.windowId) {
				this.ownedLocks.add(sessionId);
				this.touchLockHeartbeat(lockPath);
				return true;
			}

			if (!this.isLockStale(existing, lockPath)) {
				// Wait briefly if file was just created and payload write is still in progress
				if (!existing) {
					sleepSync(20);
					continue;
				}
				this.log(`[SessionLock] Session ${sessionId} is locked by pid=${existing.pid} window=${existing.windowId}`);
				return false;
			}

			// Serialize stale-lock verification + eviction + immediate acquisition under .reclaim mutex
			let acquiredInReclaim = false;
			const ran = this.withShortMutex(reclaimMutexPath, () => {
				const recheck = this.readLockPayload(lockPath);
				if (recheck && recheck.windowId === this.windowId) {
					this.ownedLocks.add(sessionId);
					this.touchLockHeartbeat(lockPath);
					acquiredInReclaim = true;
					return;
				}
				if (!fs.existsSync(lockPath)) {
					if (this.tryCreateLockFile(lockPath, sessionId)) {
						this.ownedLocks.add(sessionId);
						this.log(`[SessionLock] Acquired lock for ${sessionId}`);
						acquiredInReclaim = true;
					}
					return;
				}
				if (!this.isLockStale(recheck, lockPath)) {
					// Another window won the race and holds a live lock now
					return;
				}
				this.log(`[SessionLock] Evicting stale lock for ${sessionId}`);
				try {
					fs.unlinkSync(lockPath);
				} catch {
					// Already gone
				}
				if (this.tryCreateLockFile(lockPath, sessionId)) {
					this.ownedLocks.add(sessionId);
					this.log(`[SessionLock] Acquired lock for ${sessionId} after stale eviction`);
					acquiredInReclaim = true;
				}
			});

			if (acquiredInReclaim) {
				return true;
			}
			if (!ran) {
				sleepSync(25);
			}
		}

		return false;
	}

	public releaseLock(sessionId: string): void {
		if (!sessionId) {
			return;
		}
		this.ownedLocks.delete(sessionId);
		const lockPath = this.lockFilePath(sessionId);
		try {
			const existing = this.readLockPayload(lockPath);
			// Only unlink if we positively confirm ownership
			if (existing && existing.windowId === this.windowId) {
				fs.unlinkSync(lockPath);
				this.log(`[SessionLock] Released lock for ${sessionId}`);
			}
		} catch {
			// Ignore ENOENT or transient errors
		}
	}

	public isLockedByOther(sessionId: string): boolean {
		if (!sessionId) {
			return false;
		}
		const lockPath = this.lockFilePath(sessionId);
		if (!fs.existsSync(lockPath)) {
			return false;
		}
		const existing = this.readLockPayload(lockPath);
		if (existing && existing.windowId === this.windowId) {
			return false;
		}
		if (this.isLockStale(existing, lockPath)) {
			// Evict stale lock safely under the .reclaim mutex so we never unlink a newly created live lock
			const reclaimMutexPath = `${lockPath}.reclaim`;
			this.withShortMutex(reclaimMutexPath, () => {
				const recheck = this.readLockPayload(lockPath);
				if (fs.existsSync(lockPath) && !(recheck && recheck.windowId === this.windowId) && this.isLockStale(recheck, lockPath)) {
					try {
						fs.unlinkSync(lockPath);
					} catch {
						// Ignore
					}
				}
			});
			// Re-check whether a live lock now exists
			const after = this.readLockPayload(lockPath);
			return Boolean(after && after.windowId !== this.windowId && !this.isLockStale(after, lockPath));
		}
		return true;
	}

	public dispose(): void {
		if (this.disposed) {
			return;
		}
		this.disposed = true;
		clearInterval(this.heartbeatTimer);
		process.removeListener('exit', this.exitHandler);
		this.releaseAllOwnedLocksSync();
	}

	private ensureDirs(): void {
		fs.mkdirSync(this.sessionsDir, { recursive: true });
		fs.mkdirSync(this.locksDir, { recursive: true });
	}

	private sessionFilePath(sessionId: string): string {
		return path.join(this.sessionsDir, `${sanitizeFileKey(sessionId)}.json`);
	}

	private lockFilePath(sessionId: string): string {
		return path.join(this.locksDir, `${sanitizeFileKey(sessionId)}.lock`);
	}

	private tryCreateLockFile(lockPath: string, sessionId: string): boolean {
		const payload: LockFilePayload = {
			windowId: this.windowId,
			pid: process.pid,
			sessionId,
			acquiredAt: Date.now(),
		};
		try {
			const fd = fs.openSync(lockPath, 'wx');
			try {
				fs.writeFileSync(fd, JSON.stringify(payload), 'utf8');
			} finally {
				fs.closeSync(fd);
			}
			return true;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException)?.code;
			if (code !== 'EEXIST') {
				this.log(`[SessionLock] Unexpected error creating ${lockPath}: ${err instanceof Error ? err.message : String(err)}`);
			}
			return false;
		}
	}

	private withShortMutex(mutexPath: string, fn: () => void): boolean {
		const deadline = Date.now() + SHORT_MUTEX_WAIT_MS;
		let acquired = false;

		while (Date.now() < deadline) {
			try {
				const fd = fs.openSync(mutexPath, 'wx');
				try {
					fs.writeFileSync(fd, JSON.stringify({ windowId: this.windowId, pid: process.pid, at: Date.now() }), 'utf8');
				} finally {
					fs.closeSync(fd);
				}
				acquired = true;
				break;
			} catch (err) {
				const code = (err as NodeJS.ErrnoException)?.code;
				if (code !== 'EEXIST') {
					return false;
				}
				// Check if short mutex holder crashed or timed out
				try {
					const stat = fs.statSync(mutexPath);
					let holderDead = false;
					try {
						const parsed = JSON.parse(fs.readFileSync(mutexPath, 'utf8')) as { pid?: number };
						if (typeof parsed.pid === 'number' && !isPidAlive(parsed.pid)) {
							holderDead = true;
						}
					} catch {
						// Ignore partial write
					}
					if (holderDead || Date.now() - stat.mtimeMs > SHORT_MUTEX_STALE_MS) {
						try {
							fs.unlinkSync(mutexPath);
						} catch {
							// Another contender removed it
						}
						continue;
					}
				} catch {
					// Mutex disappeared; retry immediately
					continue;
				}
				sleepSync(10 + Math.floor(Math.random() * 15));
			}
		}

		if (!acquired) {
			return false;
		}

		try {
			fn();
			return true;
		} finally {
			try {
				fs.unlinkSync(mutexPath);
			} catch {
				// Ignore
			}
		}
	}

	private readLockPayload(lockPath: string): LockFilePayload | null {
		try {
			const raw = fs.readFileSync(lockPath, 'utf8');
			const parsed = JSON.parse(raw) as Partial<LockFilePayload>;
			if (
				typeof parsed.windowId === 'string'
				&& typeof parsed.pid === 'number'
				&& typeof parsed.sessionId === 'string'
			) {
				return {
					windowId: parsed.windowId,
					pid: parsed.pid,
					sessionId: parsed.sessionId,
					acquiredAt: typeof parsed.acquiredAt === 'number' ? parsed.acquiredAt : 0,
				};
			}
		} catch {
			// Fall through
		}
		return null;
	}

	private touchLockHeartbeat(lockPath: string): void {
		try {
			const now = new Date();
			fs.utimesSync(lockPath, now, now);
		} catch {
			// Ignore transient errors
		}
	}

	private isLockStale(payload: LockFilePayload | null, lockPath: string): boolean {
		const now = Date.now();
		let mtimeMs = 0;
		try {
			mtimeMs = fs.statSync(lockPath).mtimeMs;
		} catch {
			return true;
		}

		if (!payload) {
			// Unparseable or mid-write lockfile: treat as stale only if older than 2s
			return now - mtimeMs > 2_000;
		}
		if (!isPidAlive(payload.pid)) {
			return true;
		}
		if (mtimeMs > 0 && now - mtimeMs > LOCK_STALE_MS) {
			return true;
		}
		return false;
	}

	private refreshOwnedLocks(): void {
		if (this.disposed) {
			return;
		}
		for (const sessionId of Array.from(this.ownedLocks)) {
			const lockPath = this.lockFilePath(sessionId);
			const existing = this.readLockPayload(lockPath);
			if (existing && existing.windowId === this.windowId) {
				this.touchLockHeartbeat(lockPath);
			}
		}
	}

	private releaseAllOwnedLocksSync(): void {
		for (const sessionId of Array.from(this.ownedLocks)) {
			this.releaseLock(sessionId);
		}
		this.ownedLocks.clear();
	}
}
