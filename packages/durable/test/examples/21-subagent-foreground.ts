// 前台子 agent 工具：父对话的一次 tool call 创建并拥有一本子对话，在那里跑完一件事，
// 把子回答返回。中止这次 tool call 会中止子对话。UI 可从 tool 的 running details 找到子对话，
// 把子视图挂在这次调用下面显示。
// 有 OPENAI_API_KEY 时用 OpenAI，否则用脚本化的 faux 模型。
// 在 packages/durable 下运行：
//   node --conditions=source --experimental-strip-types test/examples/21-subagent-foreground.ts

import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, FauxResponseStep } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { obj, str } from "@earendil-works/pi-schema";
import {
	AssistantEntry,
	type ConversationId,
	configure,
	createRegistry,
	defineExtension,
	defineTool,
	type EntryId,
	type EntryRecord,
	type Extension,
	Harness,
	type LiveState,
	MemoryStorage,
	type ToolExecutionApi,
} from "../../src/index.ts";

const context = BACKGROUND_CONTEXT;

// ─── 产品代码：subagent 扩展 ────────────────────────────────────────────────

async function answerText(api: ToolExecutionApi, answer: EntryId, callContext: Context): Promise<string> {
	const entry = await api.commit((tx) => tx.entry(AssistantEntry, answer), callContext);
	const message = entry?.model?.[0] as AssistantMessage;
	return message.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("");
}

const Subagent: Extension = defineExtension({
	name: "subagent",
	tools: [
		defineTool({
			name: "subagent",
			description: "Delegate a self-contained task to a subagent and get its answer back.",
			parameters: obj({ task: str({ description: "What the subagent should do" }) }),
			// 崩溃后可重跑：会找到已创建的子对话和已提交的 submission，不另起炉灶。
			replay: "safe",
			execute: async (args, api, callContext) => {
				const { task } = args;
				// 子对话归这次 tool call 的 Task 所有：中止调用就中止子对话；子干完调用才结束。
				const child = await api.commit(async (tx) => {
					// 所有权索引记着子对话：重跑时扫到就复用，不新建。
					const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
					if (existing !== undefined) return existing.id;
					// 从父对话拷贝 agent：model、thinking、cwd、extensions、tools。
					const created = await tx.createConversation({ ownership: { kind: "task", taskId: api.taskId } });
					// 卸掉本扩展，子对话不再被提供 subagent 工具（防套娃）。
					await configure(tx, created.id, { extensions: { remove: [Subagent] } });
					return created.id;
				}, callContext);
				// 父侧 UI watch 能看到 details，从而挂上子对话。
				await api.details({ conversationId: child }, callContext);

				const handle = (await api.conversation(child, callContext))!;
				// requestId：崩溃重跑时拿回同一次 submission。
				const request = { type: "input", content: task, requestId: `subagent:${api.taskId}` } as const;
				const settled = await (await handle.submit(request, callContext)).wait(callContext);
				if (settled.status !== "done" || settled.type !== "input") {
					throw new Error(`Subagent failed: ${settled.status}`);
				}
				const text = await answerText(api, settled.answer, callContext);
				return { output: [{ type: "text", text }], details: { conversationId: child } };
			},
		}),
	],
});

// ─── 宿主搭建 ───────────────────────────────────────────────────────────────

const models = createModels();
let model = { provider: "openai", modelId: "gpt-6-sol" };
if (process.env.OPENAI_API_KEY !== undefined) {
	models.setProvider(openaiProvider());
} else {
	// 父委派 → 子作答 → 父转述。
	const faux = fauxProvider();
	models.setProvider(faux.provider);
	model = { provider: "faux", modelId: "faux-1" };
	const delegate = fauxToolCall("subagent", { task: "Name three prime numbers." }, { id: "call-1" });
	faux.setResponses([
		fauxAssistantMessage([delegate], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("2, 3, and 5.")]),
		fauxAssistantMessage([fauxText("The subagent says: 2, 3, and 5.")]),
	] satisfies FauxResponseStep[]);
}
const registry = createRegistry();
registry.install(Subagent);
const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
const root = await harness.root(context, { agent: { model } });

// ─── UI：父 transcript；每个子 agent 缩进挂在对应调用下 ─────────────────────

/** 打印一条 assistant entry 的文本和 tool call。 */
const print = (indent: string, entry: EntryRecord): void => {
	const message = entry.model?.[0];
	if (entry.kind !== "pi.assistant" || message?.role !== "assistant") return;
	for (const block of (message as AssistantMessage).content) {
		if (block.type === "text" && block.text !== "") console.log(`${indent}assistant: ${block.text}`);
		if (block.type === "toolCall") console.log(`${indent}tool ${block.name}(${JSON.stringify(block.arguments)})`);
	}
};
const attached = new Set<ConversationId>();
const attach = async (id: ConversationId, indent: string): Promise<void> => {
	attached.add(id);
	const watch = await (await harness.conversation(id, context))!.watch(context);
	let newest = watch.value.entries.at(-1)?.id ?? 0;
	watch.start(async (call) => {
		if (call.kind !== "value") return;
		const { value } = call;
		for (const entry of value.entries) if (entry.id > newest) print(indent, entry);
		newest = value.entries.at(-1)?.id ?? newest;
		// 进行中的 subagent 调用在 details 里带上子 conversationId。
		for (const slot of (value.docs["pi.live"] as LiveState).tools ?? []) {
			const child = (slot.details as { conversationId?: ConversationId } | undefined)?.conversationId;
			if (child !== undefined && !attached.has(child)) await attach(child, `${indent}  `);
		}
	});
};
await attach(root.id, "");

const submission = await root.submit(
	{ type: "input", content: "Use the subagent tool to find three prime numbers, then tell me what it said." },
	context,
);
await submission.wait(context);
await harness.waitForIdle(context);
// watch 回调在 commit 之后跑；多等一拍让最后几条打出来。
await new Promise((resolve) => setTimeout(resolve, 0));
await harness.close(context);
