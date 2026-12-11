import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { DEFAULT_RETENTION, du, readRetention, rotate, sweepState } from "../src/client/retention.ts";

const home = mkdtempSync("/tmp/pia-retain-");
process.env.PI_ACTORS_HOME = home;
after(() => rmSync(home, { recursive: true, force: true }));

const DAY = 24 * 3600 * 1000;
const MB = 1024 * 1024;
const now = Date.now();
const age = (p: string, days: number) => utimesSync(p, new Date(now - days * DAY), new Date(now - days * DAY));

function tree(id: string, opts: { finished?: boolean; ageDays?: number; bytes?: number; runtime?: string; lockPid?: number } = {}) {
	const dir = join(home, "trees", id);
	mkdirSync(join(dir, "sessions"), { recursive: true });
	mkdirSync(join(dir, "agents"), { recursive: true });
	writeFileSync(join(dir, "sessions", "kid.jsonl"), Buffer.alloc(opts.bytes ?? 1024, 120));
	writeFileSync(join(dir, "events.log"), "{}\n");
	if (opts.runtime) writeFileSync(join(dir, "config.json"), JSON.stringify({ runtimeDir: join(home, "runtime", opts.runtime) }));
	if (opts.lockPid) writeFileSync(join(dir, "broker.lock"), JSON.stringify({ pid: opts.lockPid }));
	writeFileSync(join(dir, "status.json"), JSON.stringify({ finished: opts.finished ?? false }));
	age(join(dir, "status.json"), opts.ageDays ?? 0);
	return dir;
}

const reset = () => {
	rmSync(home, { recursive: true, force: true });
	mkdirSync(home, { recursive: true });
};
const kept = (dir: string) => existsSync(join(dir, "sessions", "kid.jsonl"));

test("settings: defaults, overrides, and nonsense ignored", () => {
	const f = join(home, "settings.json");
	assert.deepEqual(readRetention(join(home, "missing.json")), DEFAULT_RETENTION);
	writeFileSync(f, JSON.stringify({ keepFinishedDays: 1, maxStateMB: 100, maxLogMB: 2 }));
	assert.deepEqual(readRetention(f), { keepMs: DAY, maxBytes: 100 * MB, logBytes: 2 * MB });
	writeFileSync(f, JSON.stringify({ keepFinishedDays: -1, maxStateMB: 0, maxLogMB: "x" }));
	assert.deepEqual(readRetention(f), DEFAULT_RETENTION);
	assert.ok(DEFAULT_RETENTION.maxBytes <= 4096 * MB, "the default budget is bounded");
});

test("finished trees go by age; running, young and locked ones stay", () => {
	reset();
	const old = tree("old", { finished: true, ageDays: 8 });
	const young = tree("young", { finished: true, ageDays: 1 });
	const running = tree("running", { ageDays: 30 });
	const closing = tree("closing", { finished: true, ageDays: 30, lockPid: process.pid });
	const r = sweepState(DEFAULT_RETENTION, now);
	assert.deepEqual(r.pruned, ["old"]);
	assert.deepEqual(readdirSync(old), ["status.json"], "only the finished marker remains (F7)");
	assert.equal(JSON.parse(readFileSync(join(old, "status.json"), "utf8")).finished, true);
	for (const d of [young, running, closing]) assert.ok(kept(d), d);
});

test("over the size budget the oldest finished trees go first, never a running one", () => {
	reset();
	const a = tree("a", { finished: true, ageDays: 3, bytes: 2 * MB });
	const b = tree("b", { finished: true, ageDays: 2, bytes: 2 * MB });
	const c = tree("c", { finished: true, ageDays: 1, bytes: 2 * MB });
	const live = tree("live", { bytes: 4 * MB });
	const r = sweepState({ ...DEFAULT_RETENTION, maxBytes: 7 * MB }, now);
	assert.deepEqual(r.pruned, ["a", "b"], "oldest first, until the budget holds");
	assert.ok(!kept(a) && !kept(b) && kept(c) && kept(live));
	assert.ok(r.bytes <= 7 * MB && r.bytes === du(home));
	const again = sweepState({ ...DEFAULT_RETENTION, maxBytes: 1 }, now);
	assert.deepEqual(again.pruned, ["c"], "a running tree is never pruned, even over budget");
	assert.ok(kept(live));
});

test("oversized logs rotate: the newest part kept in .1 from a line start, the log emptied and still appendable", () => {
	reset();
	const dir = tree("r");
	const log = join(dir, "broker.log");
	const lines = Array.from({ length: 2000 }, (_, i) => `line ${i}`).join("\n") + "\n";
	writeFileSync(log, lines);
	const klog = join(dir, "agents", "w.1.keeper.log");
	writeFileSync(klog, "small\n");
	const r = sweepState({ ...DEFAULT_RETENTION, logBytes: 4096 }, now);
	assert.deepEqual(r.rotated, [log]);
	assert.equal(statSync(log).size, 0);
	const kept1 = readFileSync(`${log}.1`, "utf8");
	assert.ok(kept1.length <= 2048 && kept1.endsWith("line 1999\n") && /^line \d+\n/.test(kept1), kept1.slice(0, 20));
	assert.equal(readFileSync(klog, "utf8"), "small\n");
	assert.equal(rotate(log, 4096), false, "nothing to do under the cap");
	assert.equal(rotate(join(dir, "nope.log"), 1), false);
});

test("runtime snapshots: unreferenced old ones and abandoned copies go; referenced and recent ones stay", () => {
	reset();
	const rt = (name: string, days: number) => {
		const p = join(home, "runtime", name);
		mkdirSync(p, { recursive: true });
		writeFileSync(join(p, "index.ts"), "");
		age(p, days);
	};
	rt("0.1.0-aaa", 30);
	rt("0.2.0-bbb", 30);
	rt("0.3.0-ccc", 1);
	rt("0.3.0-ccc.tmp-1-2", 2);
	tree("uses-b", { runtime: "0.2.0-bbb" });
	const r = sweepState(DEFAULT_RETENTION, now);
	assert.deepEqual(r.runtimes.sort(), ["0.1.0-aaa", "0.3.0-ccc.tmp-1-2"]);
	assert.deepEqual(readdirSync(join(home, "runtime")).sort(), ["0.2.0-bbb", "0.3.0-ccc"]);
	// A running tree whose references cannot be read yet keeps every snapshot.
	rt("0.0.1-old", 30);
	mkdirSync(join(home, "trees", "starting"), { recursive: true });
	assert.deepEqual(sweepState(DEFAULT_RETENTION, now).runtimes, []);
});

test("root carry files of long-gone processes go; a live process keeps its own", () => {
	reset();
	const roots = join(home, "roots");
	mkdirSync(roots, { recursive: true });
	for (const pid of [process.pid, 999_999_999]) {
		writeFileSync(join(roots, `${pid}.json`), "{}");
		age(join(roots, `${pid}.json`), 30);
	}
	writeFileSync(join(roots, "999999998.json"), "{}");
	assert.deepEqual(sweepState(DEFAULT_RETENTION, now).roots, ["999999999.json"]);
	assert.deepEqual(readdirSync(roots).sort(), [`${process.pid}.json`, "999999998.json"].sort());
});
