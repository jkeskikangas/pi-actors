// Scripted child agent for the live test: final answers become reports.
import { writeFileSync } from "node:fs";
import { fauxAssistantMessage, installFaux } from "./faux.ts";

const textOf = (m: any): string =>
	typeof m?.content === "string" ? m.content : Array.isArray(m?.content) ? m.content.map((b: any) => b.text ?? "").join("") : "";

import { fauxToolCall } from "./faux.ts";

export default function (pi: any) {
	pi.on("agent_settled", (event: { aborted: boolean }) => {
		if (event.aborted) writeFileSync("child-aborted", String(process.pid));
	});
	installFaux(pi, ({ call, context }) => {
		const msgs = context.messages ?? [];
		const last = textOf(msgs.at(-1));
		if (last.includes("resume interrupted child")) return fauxAssistantMessage(`INTERRUPT RECOVERED ${process.pid}`);
		if (last.includes("start interruptible bash")) {
			return fauxAssistantMessage(fauxToolCall("bash", { command: `echo ${process.pid} > child-ready; sleep 60; touch child-finished` }, { id: `k${call}` }), { stopReason: "toolUse" });
		}
		if (/answered your msg/.test(last)) return fauxAssistantMessage(`ANSWER RECEIVED: ${last.split("\n").slice(-3).join(" ")}`);
		if (last.includes("ask your parent")) return fauxAssistantMessage(fauxToolCall("send", { to: "parent", text: "Which API style: REST or GraphQL?" }, { id: `k${call}` }), { stopReason: "toolUse" });
		if (/^Sent \(msg /.test(last)) return fauxAssistantMessage("asked");
		if (last.includes("secret word")) {
			// A fork inherits the parent's conversation: the secret is in an earlier message.
			const secret = msgs.map(textOf).join("\n").match(/SECRET-\d+/)?.[0] ?? "none";
			return fauxAssistantMessage(`the secret is ${secret}`);
		}
		return fauxAssistantMessage(last.includes("what is 2+2") ? "ANSWER 4" : "hello from kid");
	});
}
