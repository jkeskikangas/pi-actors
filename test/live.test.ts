// Live acceptance test: real pi 1.0.x in RPC mode, scripted provider (no model calls).
// Root spawns a child, receives its pushed report, sends a follow-up, receives the second
// report, stops the child and receives its end notice.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const home = mkdtempSync("/tmp/pia-live-");
/** herdr panes this run opened (a child's pane runs in its cwd, under `home`). */
const ourPanes = (under = home): string[] => {
	const r = spawnSync("herdr", ["pane", "list"], { encoding: "utf8" });
	try {
		return (JSON.parse(r.stdout).result.panes as { pane_id: string; cwd?: string }[]).filter((p) => p.cwd?.startsWith(realpathSync(under))).map((p) => p.pane_id);
	} catch {
		return [];
	}
};

after(() => {
	// A failed test can leave panes behind once its processes are killed: close them first.
	if (process.env.HERDR_ENV === "1") for (const p of ourPanes()) spawnSync("herdr", ["pane", "close", p]);
	try {
		spawn("pkill", ["-f", home]);
	} catch {}
	if (!process.env.KEEP) setTimeout(() => rmSync(home, { recursive: true, force: true }), 500).unref();
});

const base = ["--mode", "rpc", "-ne", "-ns", "-np", "-nc", "--no-themes", "--offline"];


function runRoot(rootFixture: string, prompt: string, until: string, timeout = 110_000) {
	const env = {
		...process.env,
		PI_ACTORS_HOME: join(home, "h"),
		PI_ACTORS_SOCKET_DIR: join(home, "s"),
		// --model keeps children on the scripted provider: never a real model call.
		PI_ACTORS_CHILD_ARGS: JSON.stringify([...base.slice(2), "-e", here("./fixtures/faux-kid.ts"), "--model", "faux/faux-1"]),
	};
	const pi = spawn("pi", [...base, "-e", process.env.PI_ACTORS_EXT ?? here("../src/index.ts"), "-e", here(rootFixture), "--model", "faux/faux-1", "--session-dir", join(home, "sessions")], { env, stdio: ["pipe", "pipe", "pipe"], cwd: home });
	let buf = "";
	let stderr = "";
	const texts: string[] = [];
	const done = new Promise<string[]>((resolve, reject) => {
		const timer = setTimeout(() => {
			pi.stdin.end();
			reject(new Error(`timeout; messages: ${JSON.stringify(texts)}\nstderr: ${stderr.slice(-3000)}`));
		}, timeout);
		pi.stdout.on("data", (d) => {
			buf += d;
			let i: number;
			while ((i = buf.indexOf("\n")) >= 0) {
				const line = buf.slice(0, i);
				buf = buf.slice(i + 1);
				let ev: any;
				try {
					ev = JSON.parse(line);
				} catch {
					continue;
				}
				if (ev.type !== "message_end") continue;
				const m = ev.message;
				const t = typeof m.content === "string" ? m.content : (m.content ?? []).map((b: any) => b.text ?? (b.type === "toolCall" ? `<${b.name}>` : "")).join("");
				texts.push(`${m.role}${m.customType ? `:${m.customType}` : ""}: ${t.slice(0, 300)}`);
				if (m.role === "assistant" && t.includes(until)) {
					clearTimeout(timer);
					pi.stdin.end();
					resolve(texts);
				}
			}
		});
	});
	pi.stderr.on("data", (d) => (stderr += d));
	pi.stdin.write(`${JSON.stringify({ id: "1", type: "prompt", message: prompt })}\n`);
	return done;
}

test("interrupt cancels a real in-flight bash tool and the same child answers the follow-up", { timeout: 30_000 }, async () => {
	const texts = await runRoot("./fixtures/faux-root-interrupt.ts", "begin interrupt test", "INTERRUPT DONE", 25_000);
	assert.ok(texts.some((t) => t.includes("INTERRUPT DONE: same child PID replied")), texts.join("\n"));
});

test("fork: the child inherits the parent's conversation and runs on another model", { timeout: 120_000 }, async () => {
	const texts = await runRoot("./fixtures/faux-root-fork.ts", "start SECRET-42", "FORK DONE");
	assert.ok(texts.some((t) => t.includes("FORK DONE: saw secret")), texts.join("\n"));
});

test("reports that arrive while the root runs tools reach it batched after its last busy turn, not one per turn (pi's one-at-a-time queues)", { timeout: 120_000 }, async () => {
	const texts = await runRoot("./fixtures/faux-root-busy.ts", "start", "ALL REPORTS");
	const deliveries = texts.filter((t) => t.startsWith("custom:pi-actors") && /Report from k\d/.test(t));
	assert.ok(deliveries.some((t) => (t.match(/Report from k\d/g) ?? []).length >= 2), `reports are batched:\n${texts.join("\n")}`);
	const busyDone = texts.findIndex((t) => t.startsWith("assistant") && t.includes("BUSY DONE"));
	const first = texts.findIndex((t) => t.startsWith("custom:pi-actors") && /Report from k\d/.test(t));
	assert.ok(busyDone >= 0 && first > busyDone, `nothing was queued mid-run:\n${texts.join("\n")}`);
});

test("root ⇄ child round trip through real pi with push delivery", { timeout: 120_000 }, async () => {
	const env = {
		...process.env,
		PI_ACTORS_HOME: join(home, "h"),
		PI_ACTORS_SOCKET_DIR: join(home, "s"),
		PI_ACTORS_CHILD_ARGS: JSON.stringify([...base.slice(2), "-e", here("./fixtures/faux-kid.ts"), "--model", "faux/faux-1"]),
	};
	const pi = spawn("pi", [...base, "-e", here("../src/index.ts"), "-e", here("./fixtures/faux-root.ts"), "--model", "faux/faux-1", "--session-dir", join(home, "sessions")], { env, stdio: ["pipe", "pipe", "pipe"], cwd: home });
	let buf = "";
	let stderr = "";
	const texts: string[] = [];
	const done = new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`timeout; assistant texts: ${JSON.stringify(texts)}\nstderr: ${stderr.slice(-3000)}`)), 110_000);
		pi.stdout.on("data", (d) => {
			buf += d;
			let i: number;
			while ((i = buf.indexOf("\n")) >= 0) {
				const line = buf.slice(0, i);
				buf = buf.slice(i + 1);
				let ev: any;
				try {
					ev = JSON.parse(line);
				} catch {
					continue;
				}
				if (ev.type === "message_end") {
					const m = ev.message;
					const t = typeof m.content === "string" ? m.content : (m.content ?? []).map((b: any) => b.text ?? (b.type === "toolCall" ? `<${b.name}>` : "")).join("");
					texts.push(`${m.role}${m.customType ? `:${m.customType}` : ""}: ${t.slice(0, 200)}`);
					if (m.role === "assistant" && t.includes("ALL DONE")) {
						clearTimeout(timer);
						resolve();
					}
				}
			}
		});
	});
	pi.stderr.on("data", (d) => (stderr += d));
	pi.stdin.write(`${JSON.stringify({ id: "1", type: "prompt", message: "start" })}\n`);
	await done;
	pi.stdin.end();
	const pushed = texts.filter((t) => t.startsWith("custom:pi-actors"));
	assert.ok(pushed.some((t) => t.includes("Report from kid") && t.includes("hello from kid")), texts.join("\n"));
	assert.ok(pushed.some((t) => t.includes("ANSWER 4")), texts.join("\n"));
	assert.ok(!pushed.some((t) => t.includes("kid ended")), `a stop the root asked for is not pushed back:\n${texts.join("\n")}`);
});

test("pane placement: an interactive child in a herdr pane reports and is stopped", { timeout: 180_000, skip: process.env.HERDR_ENV !== "1" ? "needs herdr" : false }, async () => {
	const texts = await runRoot("./fixtures/faux-root-pane.ts", "start", "PANE DONE");
	assert.ok(texts.some((t) => t.includes("Report from panekid") && t.includes("hello from kid")), texts.join("\n"));
	assert.ok(!texts.some((t) => t.includes("panekid ended")), texts.join("\n"));
});

test("a herdr pane child whose broker died closes its own pane", { timeout: 240_000, skip: process.env.HERDR_ENV !== "1" ? "needs herdr" : false }, async () => {
	const dir = join(home, "orphan"); // its own cwd: other tests' panes may still be closing
	mkdirSync(dir);
	await runRoot("./fixtures/faux-root-orphan.ts", "start", "ORPHAN READY"); // the root exits after this
	const panes = ourPanes(dir);
	assert.equal(panes.length, 1, "the child's pane");
	spawnSync("pkill", ["-9", "-f", `broker/main.ts ${join(home, "h")}`]);
	// The child gives up on the broker after its grace period (60 s), then exits and closes its pane.
	for (let i = 0; ourPanes(dir).includes(panes[0]); i++) {
		assert.ok(i < 180, "the orphaned pane was not closed");
		await new Promise((r) => setTimeout(r, 1000));
	}
});

const hasTmux = (() => {
	try {
		return spawnSync("tmux", ["-V"]).status === 0;
	} catch {
		return false;
	}
})();

test("tmux placement: a child in a tmux pane reports and its pane closes when stopped", { timeout: 120_000, skip: hasTmux ? false : "needs tmux" }, async () => {
	const sock = `pia-test-${process.pid}`;
	const t = (...args: string[]) => spawnSync("tmux", ["-L", sock, ...args], { encoding: "utf8" });
	const childArgs = JSON.stringify([...base.slice(2), "-e", here("./fixtures/faux-kid.ts"), "--model", "faux/faux-1"]);
	const root = ["pi", ...base.slice(2), "-e", here("../src/index.ts"), "-e", here("./fixtures/faux-root-pane.ts"), "--model", "faux/faux-1", "--session-dir", join(home, "tmux-sessions")];
	t("new-session", "-d", "-s", "t", "-x", "220", "-y", "50", "-c", home, "-e", `PI_ACTORS_HOME=${join(home, "th")}`, "-e", `PI_ACTORS_SOCKET_DIR=${join(home, "ts")}`, "-e", `PI_ACTORS_CHILD_ARGS=${childArgs}`, "--", ...root);
	try {
		const screen = () => t("capture-pane", "-p", "-t", "t").stdout;
		const waitFor = async (pred: () => boolean, what: string, ms = 60_000) => {
			const end = Date.now() + ms;
			while (!pred()) {
				if (Date.now() > end) throw new Error(`timeout waiting for ${what}:\n${screen()}`);
				await new Promise((r) => setTimeout(r, 300));
			}
		};
		await waitFor(() => /faux-1/.test(screen()), "the root TUI");
		t("send-keys", "-t", "t", "start", "Enter");
		await waitFor(() => t("list-panes", "-t", "t", "-F", "#{pane_id}").stdout.trim().split("\n").length === 2, "the child's pane");
		await waitFor(() => /PANE DONE/.test(screen()), "the report and the stop");
		await waitFor(() => t("list-panes", "-t", "t", "-F", "#{pane_id}").stdout.trim().split("\n").length === 1, "the child's pane to close");
	} finally {
		t("kill-server");
	}
});
