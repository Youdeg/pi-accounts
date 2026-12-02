/**
 * Locked JSON file helpers.
 *
 * auth.json is locked with proper-lockfile exactly like Pi itself does
 * (`<file>.lock` directory), so our writes never interleave with Pi's own
 * OAuth refreshes or /login writes, including from other Pi processes.
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import lockfile from "proper-lockfile";

export type Credential = { type: string; [key: string]: unknown };
export type AuthData = Record<string, Credential>;

const FILE_MODE = 0o600;

function ensureFile(path: string, initial: string): void {
	const dir = dirname(path);
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
	if (!existsSync(path)) writeFileSync(path, initial, { encoding: "utf-8", mode: FILE_MODE });
}

function stripBom(text: string): string {
	return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export class CorruptJsonError extends Error {
	constructor(path: string, cause: unknown) {
		super(`Refusing to modify ${path}: it is not valid JSON (${cause instanceof Error ? cause.message : String(cause)})`);
	}
}

/** Missing/empty file -> fallback. Invalid JSON -> throws CorruptJsonError. */
export function readJsonStrict<T>(path: string, fallback: T): T {
	if (!existsSync(path)) return fallback;
	const text = stripBom(readFileSync(path, "utf-8")).trim();
	if (!text) return fallback;
	try {
		return JSON.parse(text) as T;
	} catch (error) {
		throw new CorruptJsonError(path, error);
	}
}

/** Lenient read for display purposes: any problem -> fallback. */
export function readJson<T>(path: string, fallback: T): T {
	try {
		return readJsonStrict(path, fallback);
	} catch {
		return fallback;
	}
}

function sleepSync(ms: number) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export interface WriteOptions {
	/** Write to a temp file and rename (falls back to in-place on Windows sharing errors). */
	atomic?: boolean;
	/** Keep `<file>.bak` with the previous content. */
	backup?: boolean;
}

function writeJson(path: string, value: unknown, options: WriteOptions) {
	const text = JSON.stringify(value, null, 2);
	if (options.backup && existsSync(path)) {
		try {
			copyFileSync(path, `${path}.bak`);
		} catch {
			// best effort
		}
	}
	if (options.atomic) {
		const tmp = `${path}.${process.pid}.tmp`;
		writeFileSync(tmp, text, { encoding: "utf-8", mode: FILE_MODE });
		for (let attempt = 0; attempt < 5; attempt++) {
			try {
				renameSync(tmp, path);
				return;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY") break;
				sleepSync(20 * (attempt + 1));
			}
		}
	}
	writeFileSync(path, text, { encoding: "utf-8", mode: FILE_MODE });
}

async function acquireLock(path: string): Promise<() => Promise<void>> {
	// Windows: a just-removed lock dir can be "delete pending" -> EPERM. Pi retries this too.
	for (let attempt = 0; ; attempt++) {
		try {
			return await lockfile.lock(path, {
				stale: 30_000,
				retries: { retries: 80, factor: 1.3, minTimeout: 15, maxTimeout: 500, randomize: true },
			});
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (process.platform !== "win32" || code !== "EPERM" || attempt >= 8) throw error;
			await new Promise((r) => setTimeout(r, 25 * (attempt + 1)));
		}
	}
}

/**
 * Read-modify-write a JSON file under a cross-process lock.
 * `fn` returns the next value (or undefined to leave the file untouched) and a result.
 * A corrupt file is never overwritten.
 */
export async function modifyJson<T, R>(
	path: string,
	fallback: T,
	fn: (current: T) => Promise<{ next?: T; result: R }> | { next?: T; result: R },
	options: WriteOptions = {},
): Promise<R> {
	ensureFile(path, JSON.stringify(fallback, null, 2));
	const release = await acquireLock(path);
	try {
		const current = readJsonStrict<T>(path, fallback);
		const { next, result } = await fn(current);
		if (next !== undefined) writeJson(path, next, options);
		return result;
	} finally {
		await release();
	}
}

function stable(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(stable);
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(value as Record<string, unknown>).sort()) {
			out[key] = stable((value as Record<string, unknown>)[key]);
		}
		return out;
	}
	return value;
}

export function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

/** Stable fingerprint of a credential object. Never log the input. */
export function credentialHash(credential: Credential | undefined): string | undefined {
	if (!credential) return undefined;
	return sha256(JSON.stringify(stable(credential)));
}
