// 晚加入：客户端在 run 已经进行中时才挂上。先拿到当前状态（conversation view），
// 之后只接收那之后的变更。
// 在 packages/durable 下执行：
//   node --conditions=source --experimental-strip-types test/examples/20-late-join.ts

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { obj } from "@earendil-works/pi-schema";
import {
	createRegistry,
	defineExtension,
	defineTool,
	Harness,
	type LiveState,
	MemoryStorage,
} from "../../src/index.ts";

const context = BACKGROUND_CONTEXT;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// 一个工具每 100ms 打一行，然后是慢慢流式输出的回答。
const registry = createRegistry();
registry.install(
	defineExtension({
		name: "count",
		tools: [
			defineTool({
				name: "count",
				description: "Counts to ten",
				parameters: obj({}),
				execute: async (_args, api) => {
					for (let n = 1; n <= 10; n++) {
						api.output(`${n}\n`);
						await pause(100);
					}
					return {};
				},
			}),
		],
	}),
);
const faux = fauxProvider({ tokensPerSecond: 40, tokenSize: { min: 1, max: 1 } });
faux.setResponses([
	fauxAssistantMessage([fauxToolCall("count", {}, { id: "call-1" })], { stopReason: "toolUse" }),
	fauxAssistantMessage([fauxText("Counted to ten, and this answer streams slowly.")]),
]);
const models = createModels();
models.setProvider(faux.provider);
const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });

const submission = await root.submit({ type: "input", content: "Count to ten, then tell me." }, context);
// 工具跑到一半时再加入。
await pause(500);

// view 里有最新 entries 和 documents，包括正在跑的 tool 输出，以及稍后流式中的回答。
const view = await root.watch(context);
const live = view.value.docs["pi.live"] as LiveState;
console.log(
	"view entries:",
	view.value.entries.map((entry) => entry.kind),
);
console.log("view tool slot:", live.tools?.[0]?.status, JSON.stringify(live.tools?.[0]?.output));
let shown = "";
view.start(async (call) => {
	if (call.kind !== "value") return;
	const { value } = call;
	const state = value.docs["pi.live"] as LiveState;
	const slot = state.tools?.[0];
	if (slot?.status === "running") console.log("view output now:", JSON.stringify(slot.output));
	const partial = state.generation?.message?.content.find((block) => block.type === "text")?.text ?? "";
	if (partial !== shown && partial !== "") console.log("view answer now:", JSON.stringify(partial));
	shown = partial;
	if (state.run === undefined)
		console.log(
			"view entries:",
			value.entries.map((entry) => entry.kind),
		);
});

await submission.wait(context);
await harness.waitForIdle(context);
await pause(0);
await view.stop();
await harness.close(context);
