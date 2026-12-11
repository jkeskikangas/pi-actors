import assert from "node:assert/strict";
import { test } from "node:test";
import { rexRunArgs } from "../src/placement/rex.ts";
import { rexFocusArgs } from "../src/runtime.ts";

test("rex run splits beside the root block, unfocused, with pi as the block command", () => {
	assert.deepEqual(rexRunArgs("block:r", "/w", ["pi", "--x"], { PATH: "/bin" }), [
		"run", "--json", "--focus=false", "--split=right", "-b", "block:r", "-c", "/w", "--shell=none", "--env", "PATH=/bin", "--", "pi", "--x",
	]);
});

test("rex focus targets the block id", () => {
	assert.deepEqual(rexFocusArgs("block:c"), ["block", "focus", "block:c"]);
});
