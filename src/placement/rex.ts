// Rex placement: the child runs as an interactive pi in a Rex block. pi is the block's own
// command (--shell=none, no shell), so the block's child pid is pi's pid: the identity check.

import { execFile } from "node:child_process";

function rex(args: string[], timeoutMs = 30_000): Promise<string> {
	return new Promise((resolve, reject) => {
		execFile(process.env.REX_BIN ?? "rex", args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
			if (err) return reject(new Error(`rex ${args[0]}: ${err.message}`));
			resolve(stdout.trim());
		});
	});
}

/** The rex arguments that start `argv` in a new block beside `rootBlock`, without taking focus. */
export function rexRunArgs(rootBlock: string, cwd: string, argv: string[], env: Record<string, string>): string[] {
	const envArgs = Object.entries(env).flatMap(([k, v]) => ["--env", `${k}=${v}`]);
	return ["run", "--json", "--focus=false", "--split=right", "-b", rootBlock, "-c", cwd, "--shell=none", ...envArgs, "--", ...argv];
}


export async function rexAvailable(rootBlock: string | undefined): Promise<boolean> {
	if (!rootBlock) return false;
	try {
		await rex(["block", "inspect", rootBlock, "--json"], 5000);
		return true;
	} catch {
		return false;
	}
}

export async function startRexBlock(rootBlock: string, cwd: string, argv: string[], env: Record<string, string>): Promise<string> {
	const out = await rex(rexRunArgs(rootBlock, cwd, argv, env));
	let id: unknown;
	try {
		id = JSON.parse(out)?.block_ids?.[0];
	} catch {
		// reported below
	}
	if (typeof id !== "string" || !id) throw new Error(`rex run returned ${JSON.stringify(out.slice(0, 200))}`);
	return id;
}

/** The block's process: pi itself, since it is the block command. */
export async function rexBlockPid(blockId: string): Promise<number | undefined> {
	try {
		const pid = Number(JSON.parse(await rex(["block", "call", "process", "-b", blockId], 5000))?.child?.pid);
		return Number.isFinite(pid) && pid > 0 ? pid : undefined;
	} catch {
		return undefined;
	}
}

export async function listRexBlocks(): Promise<Set<string> | undefined> {
	try {
		return new Set((await rex(["block", "ls", "-A", "-q"], 10_000)).split("\n").filter(Boolean));
	} catch {
		return undefined;
	}
}

export async function closeRexBlock(blockId: string): Promise<void> {
	await rex(["block", "close", blockId], 10_000).catch(() => {});
}
