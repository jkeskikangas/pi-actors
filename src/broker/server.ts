// BrokerServer: the only writer of a tree's state. Socket frames become Tree events; every
// event is logged (fsync) before its effects run (design D1, D2, D4, D13).

import { rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { closePane, herdrAvailable, listPanes, paneForegroundGroup, startPane } from "../placement/pane.ts";
import { closeRexBlock, listRexBlocks, rexAvailable, rexBlockPid, startRexBlock } from "../placement/rex.ts";
import { closeTmuxPane, listTmuxPanes, startTmuxPane, tmuxAvailable, tmuxPanePid } from "../placement/tmux.ts";
import { signalGroup, startHeadless } from "../placement/headless.ts";
import { decode, encode, LIMITS, PROTO, TIMING } from "../protocol.ts";
import { acquireLock, brokerDownMs, type Config, ensureDir, ensurePrivateDir, holdsLock, paneAgentName, pidAlive, releaseLock, writeFileAtomicSync } from "../runtime.ts";
import { apply, type Effect, type Event, finished, initial, nextDeadline, replay, ROOT, type SpawnRequest, type TreeState, UNSYNCED_EVENTS } from "../tree.ts";
import { EventLog } from "./log.ts";

type Role = "agent" | "keeper";

interface Conn {
	socket: Socket;
	role?: Role;
	id?: string;
	/** Tree connection generation (agents only). */
	gen?: number;
	inc?: number;
	/** The agent says it is executing a run (memory only: every connection restates it). */
	running?: boolean;
	/** What the run is doing (`<tool>: <arg>`), absent when thinking; and the agent's resolved model. */
	activity?: string;
	model?: string;
	thinking?: string;
	lastSeen: number;
	buf: string;
	/** Frames of one connection run strictly in arrival order, one at a time (sender seq order). */
	queue: Promise<void>;
}

export interface BrokerHandle {
	/** Finished-tree shutdown: Keepers are told to leave (and kill any child left). */
	stop(): Promise<void>;
	/** Stop the broker process only, like a crash: agents keep running and reconnect. */
	close(): Promise<void>;
	readonly state: TreeState;
	readonly done: Promise<void>;
}

const SLEEP_GAP_MS = 5000;
/**
 * An inspect reply lists every agent that has not ended, and of the ended ones only the newest
 * (fewer if needed to fit one frame); the rest are counted in `omitted`. status.json lists all.
 */
const INSPECT_STEPS: [ended: number, taskChars: number][] = [[50, 200], [20, 200], [20, 60], [5, 0], [0, 0]];
const INSPECT_BYTES = LIMITS.frameBytes * 2 - 1024;

export async function startBroker(dir: string, sock: string, config: Config): Promise<BrokerHandle> {
	ensureDir(dir);
	if (!acquireLock(dir)) throw new Error(`another broker holds ${join(dir, "broker.lock")}`);
	const { log, loaded } = EventLog.open(dir, config.treeId);
	let st = replay(loaded.snapshot ?? initial(config.treeId, config.limits, Date.now()), loaded.events);
	const conns = new Set<Conn>();
	const agentConn = new Map<string, Conn>();
	const keeperConn = new Map<string, Conn>();
	const panes = new Map<string, string>(); // agent id -> pane id
	const pendingHello = new Map<string, { conn: Conn; frame: HelloFrame }>();
	let resolveDone!: () => void;
	const done = new Promise<void>((r) => (resolveDone = r));
	let stopping = false;

	const logsDir = join(dir, "agents");
	ensureDir(logsDir);
	const sessionsDir = join(dir, "sessions");
	ensureDir(sessionsDir);

	// A failing disk (ENOSPC, EIO) is reported once per kind of write, and again once it works.
	const ioErrors = new Map<string, string>();
	const ioFailed = (what: string, err: unknown) => {
		if (!ioErrors.has(what)) console.error(`${new Date().toISOString()} ${what} failed: ${(err as Error)?.message ?? err}; will retry`);
		ioErrors.set(what, String(err));
	};
	const ioOk = (what: string) => {
		if (ioErrors.delete(what)) console.error(`${new Date().toISOString()} ${what} works again`);
	};

	const send = (c: Conn | undefined, frame: object) => {
		if (!c || c.socket.destroyed) return;
		let line: string;
		try {
			line = encode(frame);
		} catch (err) {
			console.error(`${new Date().toISOString()} frame ${(frame as { t?: string }).t} to ${c.id ?? "?"} not sent: ${(err as Error).message}`);
			return;
		}
		c.socket.write(line);
	};

	// ------------------------------------------------------------ events and effects

	let timer: NodeJS.Timeout | undefined;
	let paneTimer: NodeJS.Timeout | undefined;
	let lockLost = false;
	function loseLock() {
		if (lockLost) return;
		lockLost = true;
		console.error("lost the broker lock; stopping");
		stopping = true; // no compaction or status writes: the log is not ours any more
		for (const c of conns) c.socket.destroy();
		// No server.close(): it unlinks the socket path, which is now the new broker's. The
		// process exits (main.ts); stop accepting until then.
		server.removeAllListeners("connection");
		server.on("connection", (s) => s.destroy());
		clearInterval(timer);
		clearInterval(paneTimer);
		resolveDone();
	}

	const run = (ev: Event, ctx?: Conn): Effect[] => {
		// Never write to a log another broker owns, not even before the next timer check (N2).
		// Cheap next to the fsync: one small read.
		if (lockLost || !holdsLock(dir)) {
			loseLock();
			return [];
		}
		const r = apply(st, ev);
		st = r.state;
		log.append(ev, Date.now(), !UNSYNCED_EVENTS.has(ev.type));
		for (const e of r.effects) perform(e, ctx);
		writeStatus();
		return r.effects;
	};

	const perform = (e: Effect, ctx?: Conn) => {
		switch (e.type) {
			case "welcome": {
				if (!ctx) return;
				const a = st.agents[e.to];
				ctx.id = e.to;
				ctx.gen = a.conn;
				ctx.inc = a.inc;
				agentConn.set(e.to, ctx);
				send(ctx, { t: "welcome", lastSeq: e.lastSeq, mailbox: e.mailbox, id: e.to, inc: a.inc, parent: a.parent, treeId: st.treeId });
				break;
			}
			case "reject":
				send(ctx, { t: "reject", reason: e.reason });
				ctx?.socket.end();
				break;
			case "hold":
				break; // re-applied when the Keeper's proc_start arrives
			case "superseded": {
				const old = agentConn.get(e.id);
				if (old && old !== ctx) {
					send(old, { t: "superseded" });
					old.id = undefined; // its close must not disconnect the new connection
					old.socket.end();
				}
				break;
			}
			case "respond":
				send(agentConn.get(e.to), { t: "resp", seq: e.seq, response: e.response });
				break;
			case "fetched":
				send(agentConn.get(e.to), { t: "fetched", fetchId: e.fetchId, message: e.message });
				break;
			case "notify":
				send(agentConn.get(e.id), { t: "mail", urgent: e.urgent });
				break;
			case "interrupt":
				send(agentConn.get(e.id), { t: "interrupt" });
				break;
			case "terminate":
				send(agentConn.get(e.id), { t: "terminate", reason: e.reason });
				break;
			case "signal": {
				const k = keeperConn.get(e.id);
				const a = st.agents[e.id];
				if (k) send(k, { t: "signal", sig: e.sig });
				else if (a?.pid && a.spec?.placement === "headless") signalGroup(a.pid, e.sig);
				else if (panes.has(e.id) && e.sig === "KILL") void mux.close(panes.get(e.id)!);
				break;
			}
			case "start":
				void start(e.id, e.inc, e.spec, e.parentSessionFile, e.resumeSessionFile).catch((err) => console.error("start error", err));
				break;
			case "down": {
				const pane = panes.get(e.id);
				if (pane) {
					panes.delete(e.id);
					void mux.close(pane);
				}
				if (finished(st)) void shutdown();
				break;
			}
		}
	};

	// ------------------------------------------------------------ the root's multiplexer (optional)

	const mux = {
		available: () => (config.mux === "rex" ? rexAvailable(config.rootPaneId) : config.mux === "tmux" ? tmuxAvailable(config.rootPaneId) : config.mux === "herdr" ? herdrAvailable(config.rootPaneId) : Promise.resolve(false)),
		start: async (id: string, cwd: string, piArgs: string[]): Promise<string> => {
			if (config.mux === "tmux" || config.mux === "rex") {
				// A tmux pane / Rex block starts with its own environment: pass what the child needs explicitly.
				const env: Record<string, string> = {};
				for (const k of ["PI_ACTORS_HOME", "PI_ACTORS_SOCKET_DIR", "PATH"]) if (process.env[k]) env[k] = process.env[k]!;
				const start = config.mux === "rex" ? startRexBlock : startTmuxPane;
				return start(config.rootPaneId!, cwd, [...config.piCommand, ...piArgs], env);
			}
			return (await startPane(config.rootPaneId!, paneAgentName(config.treeId, id), cwd, piArgs)).paneId;
		},
		pid: (pane: string) => (config.mux === "rex" ? rexBlockPid(pane) : config.mux === "tmux" ? tmuxPanePid(pane) : paneForegroundGroup(pane)),
		list: () => (config.mux === "rex" ? listRexBlocks() : config.mux === "tmux" ? listTmuxPanes() : listPanes()),
		close: (pane: string) => (config.mux === "rex" ? closeRexBlock(pane) : config.mux === "tmux" ? closeTmuxPane(pane) : closePane(pane)),
	};

	// ------------------------------------------------------------ placement

	const childArgs = (id: string, inc: number, spec: SpawnRequest, parentSession?: string, resumeSession?: string): string[] => {
		const args = [
			"-e", join(config.runtimeDir, "index.ts"),
			`--actors-runtime=${config.runtimeDir}`,
			`--actors-socket=${sock}`,
			`--actors-tree=${config.treeId}`,
			`--actors-id=${id}`,
			`--actors-inc=${inc}`,
			"--session-dir", sessionsDir,
		];
		if (resumeSession) args.push("--session", resumeSession);
		else if (spec.context === "fork" && parentSession) args.push("--fork", parentSession);
		// Built-in pi options take the value as a separate argument; only extension flags accept --name=value.
		if (spec.model) args.push("--model", spec.model);
		if (spec.thinking) args.push("--thinking", spec.thinking);
		if (spec.fast) args.push("--actors-fast=1");
		args.push(...(config.childArgs ?? []));
		return args;
	};

	/** A child that cannot start ends now with a reason, instead of after the start timeout (F1). */
	const startFailed = (id: string, inc: number, err: unknown) => {
		try {
			writeFileSync(join(logsDir, `${id}.${inc}.start-error`), String(err));
		} catch (e) {
			console.error(`${new Date().toISOString()} ${id}.${inc} could not start: ${err}; and its start-error file failed: ${(e as Error).message}`);
		}
		const a = st.agents[id];
		if (a && a.inc === inc && a.status !== "down") run({ type: "procExit", now: Date.now(), id, inc, code: null, signal: "start_failed" });
	};

	const start = async (id: string, inc: number, spec: SpawnRequest, parentSession?: string, resumeSession?: string) => {
		const cwd = spec.cwd ?? config.rootCwd;
		const piArgs = childArgs(id, inc, spec, parentSession, resumeSession);
		try {
			if (spec.placement === "pane") {
				if (!(await mux.available())) throw new Error("no terminal multiplexer (herdr, tmux or Rex) for a pane child");
				const paneId = await mux.start(id, cwd, piArgs);
				panes.set(id, paneId);
				run({ type: "placed", id, inc, paneId }); // logged: survives broker restarts (F5)
				const held = pendingHello.get(id);
				if (held) {
					pendingHello.delete(id);
					await helloEvent(held.conn, held.frame);
				}
				return;
			}
			const argv = config.childCommand ? [...config.childCommand, ...piArgs] : [...config.piCommand, "--mode", "rpc", ...piArgs];
			startHeadless(config.runtimeDir, { id, inc, socket: sock, argv, cwd, logDir: logsDir, graceMs: TIMING.childGraceMs, treeDir: dir, brokerDownMs: brokerDownMs(config) }, (err) => startFailed(id, inc, err));
		} catch (err) {
			startFailed(id, inc, err);
		}
	};

	// ------------------------------------------------------------ frames

	interface HelloFrame {
		t: "hello";
		proto: number;
		id: string;
		inc: number;
		pid: number;
		sessionId?: string;
		sessionFile?: string;
		recordedPidAlive?: boolean;
	}

	const ownsPid = async (f: HelloFrame): Promise<boolean> => {
		const a = st.agents[f.id];
		if (!a || f.id === ROOT) return true;
		if (a.pid !== undefined && a.pid === f.pid) return true; // the recorded pid (also after a restart)
		if (a.spec?.placement === "pane") {
			const pane = panes.get(f.id);
			return pane ? (await mux.pid(pane)) === f.pid : false;
		}
		return a.pid === undefined || a.pid === f.pid;
	};

	const helloEvent = async (c: Conn, f: HelloFrame) => {
		if (f.proto !== PROTO) {
			send(c, { t: "proto_mismatch", broker: PROTO, client: f.proto });
			c.socket.end();
			return;
		}
		c.role = "agent";
		// A pane child can say hello before `herdr agent start` returns its pane: hold it until then.
		const a0 = st.agents[f.id];
		if (a0?.spec?.placement === "pane" && a0.status === "starting" && !panes.has(f.id)) {
			pendingHello.set(f.id, { conn: c, frame: f });
			return;
		}
		const owns = await ownsPid(f);
		// A hello held, or checked, past its connection's end is void: the agent has already dropped
		// that connection (its client does so when the broker is slow) and may be live on a new one.
		if (c.socket.destroyed || !conns.has(c)) return;
		const fx = run({
			type: "hello", now: Date.now(), id: f.id, inc: f.inc, pid: f.pid, sessionId: f.sessionId, sessionFile: f.sessionFile,
			ownsPid: owns, recordedPidAlive: f.id === ROOT ? !!st.agents[ROOT]?.pid && pidAlive(st.agents[ROOT].pid!) : undefined,
		}, c);
		if (fx.some((e) => e.type === "hold")) pendingHello.set(f.id, { conn: c, frame: f });
	};

	const onFrame = async (c: Conn, f: Record<string, unknown>) => {
		c.lastSeen = Date.now();
		const now = Date.now();
		switch (f.t) {
			case "hello":
				return helloEvent(c, f as unknown as HelloFrame);
			case "keeper_hello": {
				if (f.proto !== PROTO) return c.socket.end();
				c.role = "keeper";
				c.id = String(f.id);
				c.inc = Number(f.inc);
				const a = st.agents[c.id];
				// An older incarnation's Keeper must not take the current one's place for signals.
				if (a && a.inc === c.inc) keeperConn.set(c.id, c);
				send(c, { t: "welcome" });
				// A Keeper that outlived its broker reattaches to a tree that has declared its child gone
				// (ended, or since resumed as a new incarnation): the link rule applies now.
				if (!a || a.inc !== c.inc || a.status === "down") send(c, { t: "signal", sig: "KILL" });
				return;
			}
			case "proc_start": {
				if (c.role !== "keeper" || !c.id) return;
				run({ type: "procStart", id: c.id, inc: c.inc!, pid: Number(f.pid) });
				const held = pendingHello.get(c.id);
				if (held) {
					pendingHello.delete(c.id);
					await helloEvent(held.conn, held.frame);
				}
				return;
			}
			case "proc_exit":
				if (c.role !== "keeper" || !c.id) return;
				run({ type: "procExit", now, id: c.id, inc: c.inc!, code: (f.code as number | null) ?? null, signal: (f.signal as string | null) ?? null });
				return send(c, { t: "ack_exit" });
			case "hb":
				return send(c, { t: "hb" });
		}
		// Everything below needs the agent's current connection. A stale one gets an answer, never silence (F2).
		if (c.role !== "agent" || !c.id || agentConn.get(c.id) !== c) {
			if (f.t === "op") send(c, { t: "resp", seq: f.seq, response: { ok: false, error: "not_live", detail: "not the current connection" } });
			if (f.t === "fetch") send(c, { t: "fetched", fetchId: f.fetchId, message: null });
			return;
		}
		const id = c.id;
		switch (f.t) {
			case "op": {
				const seq = Number(f.seq);
				const op = String(f.op);
				if (op === "spawn") {
					const req = f.req as SpawnRequest;
					// Resume only once the broker itself sees the old process gone (F15).
					const old = req?.resume ? st.agents[req.resume] : undefined;
					const resumeProcGone = old ? await processGone(old) : undefined;
					// The check may outlive the connection: a superseded one must not apply anything.
					if (agentConn.get(id) !== c) return send(c, { t: "resp", seq, response: { ok: false, error: "not_live", detail: "not the current connection" } });
					run({ type: "spawn", now, from: id, seq, req, resumeProcGone });
				}
				else if (op === "send") run({ type: "send", now, from: id, seq, to: String(f.to ?? ""), kind: f.kind as "mail", body: String(f.body ?? ""), tag: f.tag as string | undefined, ref: f.ref as string | undefined, urgent: !!f.urgent, interrupt: f.interrupt === true });
				else if (op === "exit") run({ type: "exit", now, from: id, seq, result: String(f.result ?? ""), truncated: !!f.truncated, error: !!f.error });
				else if (op === "kill") run({ type: "kill", now, from: id, seq, target: String(f.target) });
				else if (op === "forget") run({ type: "forget", now, from: id, seq, target: String(f.target) });
				return;
			}
			case "fetch":
				run({ type: "fetch", id, fetchId: String(f.fetchId), all: !!f.all, kind: f.kind as never, from: f.from as string | undefined, tag: f.tag as string | undefined, ref: f.ref as string | undefined }, c);
				return;
			case "ack":
				run({ type: "ack", id, msgId: String(f.msgId) });
				return;
			case "release":
				run({ type: "release", id, msgId: String(f.msgId) });
				return;
			case "run":
				c.running = !!f.running;
				c.activity = c.running && typeof f.activity === "string" && f.activity ? f.activity.slice(0, 80) : undefined;
				if (typeof f.model === "string" && f.model) c.model = f.model.slice(0, 120);
				if (typeof f.thinking === "string" && f.thinking) c.thinking = f.thinking.slice(0, 16);
				return writeStatus();
			case "bye":
				return; // the close that follows disconnects; the reason is informational
			case "inspect":
				return send(c, { t: "inspect", reqId: f.reqId, state: inspect(id) });
			case "stop_tree":
				if (id !== ROOT) return;
				run({ type: "stop", now });
				return;
		}
	};

	const processGone = async (a: TreeState["agents"][string]): Promise<boolean> => {
		if (a.procGone) return true;
		if (a.spec?.placement === "pane") return a.paneId ? !(await mux.list())?.has(a.paneId) : true;
		return !a.pid || !pidAlive(a.pid);
	};

	type Agent = TreeState["agents"][string];
	const agentView = (a: Agent, taskChars: number) => {
		const conn = a.status === "down" ? undefined : agentConn.get(a.id);
		const running = a.status === "live" && !!conn?.running;
		const activity = a.status !== "live" ? undefined : running ? (conn?.activity ?? "thinking") : "idle";
		return {
		id: a.id, parent: a.parent, status: a.status, inc: a.inc, reason: a.reason, connected: a.connected, running, activity,
		startedAt: a.status === "down" ? undefined : a.startedAt, timeoutS: a.spec?.timeoutS,
		placement: a.spec?.placement, paneId: a.paneId, model: conn?.model ?? a.spec?.model, thinking: conn?.thinking ?? a.spec?.thinking, fast: a.spec?.fast, mailbox: (st.mailbox[a.id] ?? []).length, spawns: a.spawns, limits: a.limits, sessionFile: a.sessionFile, task: taskChars > 0 ? a.spec?.task?.slice(0, taskChars) : undefined,
		};
	};

	/** The whole tree (status.json), or what fits one frame (the inspect reply). */
	const inspect = (forId: string, full = false) => {
		const all = Object.values(st.agents);
		const base = { treeId: st.treeId, self: forId, now: Date.now(), liveChildren: all.filter((a) => a.parent === forId && a.status !== "down").length };
		if (full) return { ...base, agents: all.map((a) => agentView(a, 200)) };
		const listed = (ended: number): Set<string> => {
			const keep = new Set<string>();
			// An agent listed brings its ancestors: the panel walks the tree down from `self`.
			const add = (id: string | null) => {
				for (let a = id ? st.agents[id] : undefined; a && !keep.has(a.id); a = a.parent ? st.agents[a.parent] : undefined) keep.add(a.id);
			};
			add(forId);
			for (const a of all) if (a.status !== "down") add(a.id);
			if (ended > 0) for (const a of all.filter((a) => a.status === "down" && !keep.has(a.id)).slice(-ended)) add(a.id);
			return keep;
		};
		let reply: ReturnType<typeof agentView>[] = [];
		for (const [ended, taskChars] of INSPECT_STEPS) {
			const keep = listed(ended);
			reply = all.filter((a) => keep.has(a.id)).map((a) => agentView(a, taskChars));
			if (Buffer.byteLength(JSON.stringify(reply)) <= INSPECT_BYTES) break;
		}
		// Still too large (thousands running): this agent and its own children only.
		if (Buffer.byteLength(JSON.stringify(reply)) > INSPECT_BYTES) reply = reply.filter((a) => a.id === forId || a.parent === forId).slice(0, 100);
		const omitted = all.length - reply.length;
		return { ...base, agents: reply, ...(omitted > 0 ? { omitted } : {}) };
	};

	// ------------------------------------------------------------ status file

	let statusTimer: NodeJS.Timeout | undefined;
	let statusOwed = false;
	const writeStatus = () => {
		if (statusTimer) return;
		statusTimer = setTimeout(() => {
			statusTimer = undefined;
			if (stopping) return;
			// Atomic: a full disk leaves the previous status, never an empty one. Retried by the tick.
			try {
				writeFileAtomicSync(join(dir, "status.json"), JSON.stringify({ updated: new Date().toISOString(), pid: process.pid, ...inspect(ROOT, true) }, null, 1));
				statusOwed = false;
				ioOk("status.json write");
			} catch (err) {
				statusOwed = true;
				ioFailed("status.json write", err);
			}
		}, 1000);
		statusTimer.unref();
	};

	// ------------------------------------------------------------ server

	ensurePrivateDir(dirname(sock)); // shared /tmp: must be ours and private (F6)
	rmSync(sock, { force: true }); // we hold the lock, so any socket file here is stale
	const server: Server = createServer((socket) => {
		const c: Conn = { socket, lastSeen: Date.now(), buf: "", queue: Promise.resolve() };
		conns.add(c);
		socket.setEncoding("utf8");
		socket.on("data", (data: string) => {
			const { frames, rest } = decode(c.buf + data);
			c.buf = rest.length > 256 * 1024 ? "" : rest;
			// Chained, never concurrent: an awaiting frame (spawn with resume) must not be overtaken.
			for (const f of frames) c.queue = c.queue.then(async () => void (await onFrame(c, f as Record<string, unknown>))).catch((err) => console.error("frame error", err));
		});
		socket.on("error", () => {});
		socket.on("close", () => {
			conns.delete(c);
			if (c.role === "keeper" && c.id && keeperConn.get(c.id) === c) keeperConn.delete(c.id);
			if (c.role === "agent" && c.id && agentConn.get(c.id) === c) {
				agentConn.delete(c.id);
				if (!stopping) run({ type: "disconnect", now: Date.now(), id: c.id, conn: c.gen! });
			}
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(sock, () => resolve());
	});

	// Recovery: replayed state, downtime-shifted deadlines, swept orphans; logged (D2).
	const downtime = loaded.lastTime ? Math.max(0, Date.now() - loaded.lastTime) : 0;
	if (loaded.events.length > 0 || loaded.snapshot) run({ type: "recover", now: Date.now(), downtimeMs: downtime });
	// Panes placed before a restart are known again (F5).
	for (const a of Object.values(st.agents)) if (a.paneId && a.status !== "down") panes.set(a.id, a.paneId);
	if (log.needsCompaction() || loaded.events.length > 1000) log.compact(st, Date.now());

	// ------------------------------------------------------------ timers: ticks, heartbeats, sleep, panes

	let lastWall = Date.now();
	let lastMono = performance.now();
	timer = setInterval(() => {
		try {
			tick();
		} catch (err) {
			console.error(`${new Date().toISOString()} tick error`, err); // never let one tick end the broker
		}
	}, 1000);
	function tick() {
		const wall = Date.now();
		const mono = performance.now();
		const slept = wall - lastWall - (mono - lastMono);
		lastWall = wall;
		lastMono = mono;
		if (slept > SLEEP_GAP_MS) {
			run({ type: "slept", ms: Math.round(slept) });
			for (const c of conns) c.lastSeen = wall;
		}
		for (const c of conns) if (wall - c.lastSeen > TIMING.heartbeatTimeoutMs) c.socket.destroy();
		// Never run alongside another broker on the same log (N2).
		if (lockLost || !holdsLock(dir)) return loseLock();
		const due = nextDeadline(st);
		if (due !== undefined && wall >= due) run({ type: "tick", now: wall });
		if (log.failing) log.flush(); // a full disk freed: write the held events
		if (statusOwed) writeStatus();
		if (log.needsCompaction(wall)) log.compact(st, wall);
	}

	paneTimer = setInterval(async () => {
		try {
			if (panes.size === 0) return;
			const alive = await mux.list();
			if (!alive) return;
			for (const [id, pane] of panes) {
				if (alive.has(pane)) continue;
				panes.delete(id);
				const a = st.agents[id];
				if (a && a.status !== "down") run({ type: "procExit", now: Date.now(), id, inc: a.inc, code: null, signal: "pane_closed" });
			}
		} catch (err) {
			console.error(`${new Date().toISOString()} pane check error`, err);
		}
	}, 5000);

	/**
	 * Stop this broker process only (SIGTERM, SIGINT, SIGHUP): like a crash, the tree goes on.
	 * Keepers keep their children and reconnect to the next broker, which replays the log.
	 */
	const close = async () => {
		if (stopping) return;
		stopping = true;
		clearInterval(timer);
		clearInterval(paneTimer);
		for (const c of conns) c.socket.destroy();
		await new Promise<void>((r) => server.close(() => r()));
		rmSync(sock, { force: true });
		log.close();
		releaseLock(dir);
		resolveDone();
	};

	/** The tree is finished: tell Keepers to leave, compact, exit. */
	const shutdown = async () => {
		if (stopping) return;
		stopping = true;
		clearInterval(timer);
		clearInterval(paneTimer);
		log.compact(st, Date.now()); // or keep the uncompacted log
		try {
			writeFileAtomicSync(join(dir, "status.json"), JSON.stringify({ updated: new Date().toISOString(), finished: finished(st), ...inspect(ROOT, true) }, null, 1));
		} catch (err) {
			// Without it a finished tree could be restarted empty: say so (F7).
			console.error(`${new Date().toISOString()} final status.json write failed: ${(err as Error).message}`);
		}
		// Keepers would otherwise hold their exit reports for the full grace period.
		for (const k of keeperConn.values()) send(k, { t: "shutdown" });
		await new Promise((r) => setTimeout(r, 100));
		for (const c of conns) c.socket.destroy();
		await new Promise<void>((r) => server.close(() => r()));
		rmSync(sock, { force: true });
		log.close();
		releaseLock(dir);
		resolveDone();
	};

	// A finished tree has nothing to serve: exit instead of lingering forever (F7).
	if (finished(st)) void shutdown();

	return {
		stop: shutdown,
		close,
		get state() {
			return st;
		},
		done,
	};
}

