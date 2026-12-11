// Retention: keep ~/.pi/agent/actors bounded (finished trees by age and by total size, oversized
// logs, unused runtime snapshots, stale root carry files). Best effort: never throws, never touches
// what a running tree needs (its sessions, event log, config or runtime snapshot).

import { readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pidAlive, stateRoot } from "../runtime.ts";
import { DEFAULT_KEEP_FINISHED_DAYS, pruneFinishedTrees, pruneTree, treeLocked } from "./launcher.ts";

const DAY = 24 * 3600 * 1000;
const MB = 1024 * 1024;

export interface Retention {
	/** Finished trees keep their transcripts this long (`keepFinishedDays`). */
	keepMs: number;
	/** Whole state directory budget (`maxStateMB`): beyond it the oldest finished trees go first. */
	maxBytes: number;
	/** A log beyond this (`maxLogMB`) is rotated: its newest half kept in `<log>.1`, the log emptied. */
	logBytes: number;
}

export const DEFAULT_RETENTION: Retention = { keepMs: DEFAULT_KEEP_FINISHED_DAYS * DAY, maxBytes: 2048 * MB, logBytes: 4 * MB };

/** Retention from ~/.pi/agent/pi-actors.json, defaults for anything missing or invalid. */
export function readRetention(settingsPath = join(homedir(), ".pi", "agent", "pi-actors.json")): Retention {
	let s: Record<string, unknown> = {};
	try {
		s = JSON.parse(readFileSync(settingsPath, "utf8"));
	} catch {
		// defaults
	}
	const num = (v: unknown, scale: number, min: number, d: number) => (typeof v === "number" && Number.isFinite(v) && v >= min ? v * scale : d);
	return {
		keepMs: num(s.keepFinishedDays, DAY, 0, DEFAULT_RETENTION.keepMs),
		maxBytes: num(s.maxStateMB, MB, 1, DEFAULT_RETENTION.maxBytes),
		logBytes: num(s.maxLogMB, MB, 0.0625, DEFAULT_RETENTION.logBytes),
	};
}

export interface SweepResult {
	/** Finished trees pruned for age, then for size. */
	pruned: string[];
	rotated: string[];
	runtimes: string[];
	roots: string[];
	/** Bytes under the state root after the sweep. */
	bytes: number;
}

export function sweepState(r: Retention = DEFAULT_RETENTION, now = Date.now()): SweepResult {
	const root = stateRoot();
	const out: SweepResult = { pruned: [], rotated: [], runtimes: [], roots: [], bytes: 0 };
	try {
		out.pruned.push(...pruneFinishedTrees(r.keepMs, now));
	} catch {
		// best effort
	}
	const treesDir = join(root, "trees");
	const trees = list(treesDir).map((id) => ({ id, dir: join(treesDir, id) }));
	for (const t of trees) for (const log of logsOf(t.dir)) if (rotate(log, r.logBytes)) out.rotated.push(log);
	out.runtimes = pruneRuntimes(root, trees.map((t) => t.dir), now, r.keepMs);
	out.roots = pruneRoots(join(root, "roots"), now, r.keepMs);
	// Over budget: the oldest finished trees go first, whatever their age.
	let total = du(root);
	if (total > r.maxBytes) {
		const finished = trees
			.map((t) => ({ ...t, st: readStatus(t.dir) }))
			.filter((t) => t.st?.finished === true && !t.st.pruned)
			.sort((a, b) => a.st!.mtime - b.st!.mtime);
		for (const t of finished) {
			if (total <= r.maxBytes) break;
			if (treeLocked(t.dir)) continue;
			const size = du(t.dir);
			if (pruneTree(t.dir, now)) {
				out.pruned.push(t.id);
				total -= size;
			}
		}
		total = du(root);
	}
	out.bytes = total;
	return out;
}

function list(dir: string): string[] {
	try {
		return readdirSync(dir);
	} catch {
		return [];
	}
}

function readStatus(dir: string): { finished?: boolean; pruned?: string; mtime: number } | undefined {
	try {
		const p = join(dir, "status.json");
		return { ...JSON.parse(readFileSync(p, "utf8")), mtime: statSync(p).mtimeMs };
	} catch {
		return undefined;
	}
}

/** Bytes on disk under `path` (allocated blocks where known, else apparent size). */
export function du(path: string): number {
	try {
		const s = statSync(path);
		const own = typeof s.blocks === "number" ? s.blocks * 512 : s.size;
		if (!s.isDirectory()) return own;
		return own + list(path).reduce((n, e) => n + du(join(path, e)), 0);
	} catch {
		return 0;
	}
}

/** Append-only logs of a tree: broker.log and every agent's keeper/stderr log. */
function logsOf(dir: string): string[] {
	return [join(dir, "broker.log"), ...list(join(dir, "agents")).filter((f) => f.endsWith(".log")).map((f) => join(dir, "agents", f))];
}

/**
 * A log beyond `max` keeps its newest `max / 2` bytes (from a line start) in `<log>.1` and starts
 * over. Writers hold it open with O_APPEND, so they keep writing at the new end: truncating in
 * place, not renaming, keeps their output in the file we look at.
 */
export function rotate(path: string, max: number): boolean {
	try {
		if (statSync(path).size <= max) return false;
		const buf = readFileSync(path);
		const tail = buf.subarray(Math.max(0, buf.length - Math.floor(max / 2)));
		const nl = tail.indexOf(10);
		writeFileSync(`${path}.1`, nl >= 0 && nl < tail.length - 1 ? tail.subarray(nl + 1) : tail);
		truncateSync(path, 0);
		return true;
	} catch {
		return false;
	}
}

/**
 * Runtime snapshots no tree names any more (config, its backup, or a Keeper spec) and older than
 * `keepMs`, plus abandoned half-built copies. A tree whose references cannot be read keeps them all.
 */
function pruneRuntimes(root: string, treeDirs: string[], now: number, keepMs: number): string[] {
	const rtDir = join(root, "runtime");
	const names = list(rtDir);
	if (names.length === 0) return [];
	let refs = "";
	for (const dir of treeDirs) {
		const st = readStatus(dir);
		if (st?.pruned) continue;
		const files = ["config.json", "config.json.bak"].map((f) => join(dir, f)).concat(list(join(dir, "agents")).filter((f) => f.endsWith(".keeper.json")).map((f) => join(dir, "agents", f)));
		let read = 0;
		for (const f of files) {
			try {
				refs += readFileSync(f, "utf8");
				read++;
			} catch {
				// missing
			}
		}
		// An unfinished tree with nothing readable may be starting: keep every snapshot.
		if (read === 0 && st?.finished !== true) return [];
	}
	const removed: string[] = [];
	for (const name of names) {
		const p = join(rtDir, name);
		try {
			const age = now - statSync(p).mtimeMs;
			const keep = name.includes(".tmp-") ? age < DAY : age < keepMs || refs.includes(name);
			if (keep) continue;
			rmSync(p, { recursive: true, force: true });
			removed.push(name);
		} catch {
			// vanished
		}
	}
	return removed;
}

/** Carry files (roots/<pid>.json) of root processes long gone. */
function pruneRoots(dir: string, now: number, keepMs: number): string[] {
	const removed: string[] = [];
	for (const f of list(dir)) {
		const pid = Number(f.replace(/\.json$/, ""));
		const p = join(dir, f);
		try {
			if (now - statSync(p).mtimeMs < keepMs || (Number.isInteger(pid) && pid > 0 && pidAlive(pid))) continue;
			rmSync(p, { force: true });
			removed.push(f);
		} catch {
			// vanished
		}
	}
	return removed;
}
