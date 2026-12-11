import { readFileSync } from "node:fs";
import { fauxAssistantMessage, fauxToolCall, installFaux } from "./faux.ts";

export default function (pi: any) {
	installFaux(pi, ({ call, context }) => {
		const last = context.messages.at(-1);
		const text = typeof last?.content === "string" ? last.content : (last?.content ?? []).map((b: any) => b.text ?? "").join("");
		const tool = (name: string, args: Parameters<typeof fauxToolCall>[1]) => fauxAssistantMessage(fauxToolCall(name, args, { id: `c${call}` }), { stopReason: "toolUse" });
		if (text.includes("begin interrupt test")) return tool("spawn", { name: "worker", task: "start interruptible bash" });
		if (text.includes("Started worker")) return tool("bash", { command: "for i in {1..100}; do test -s child-ready && { echo BASH_ACTIVE; exit; }; sleep 0.1; done; exit 1" });
		if (text.includes("BASH_ACTIVE")) return tool("send", { to: "worker", interrupt: true, text: "resume interrupted child" });
		const pid = text.match(/INTERRUPT RECOVERED (\d+)/)?.[1];
		if (pid && pid === readFileSync("child-ready", "utf8").trim() && pid === readFileSync("child-aborted", "utf8")) return fauxAssistantMessage("INTERRUPT DONE: same child PID replied");
		return fauxAssistantMessage("waiting for interrupted child");
	});
}
