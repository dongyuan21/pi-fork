// 旁路的 reviewer agent：更便宜的模型、审查角色与多轮循环、只读工具、独立的项目 checkout。
// 在 packages/durable 下运行：
//   node --conditions=source --experimental-strip-types test/examples/27-reviewer.ts
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { NodeExecutionEnv } from "../../src/env/node.ts";
import {
	AssistantEntry,
	createRegistry,
	defineExtension,
	GenerationTask,
	Harness,
	hook,
	MemoryStorage,
	section,
} from "../../src/index.ts";
import { CodingTools, createReadTool } from "../../src/tools/index.ts";

const context = BACKGROUND_CONTEXT;
const textOf = (message: AssistantMessage) =>
	message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");

// ─── 产品代码：reviewer 扩展 ────────────────────────────────────────────────

const DONE = "No further findings.";
// 角色 + 审查循环：只要回答里还没说「没有更多发现」，就再逼一轮。
const Reviewer = defineExtension({
	name: "reviewer",
	sections: [section("role", () => `You review diffs. Report problems as a list. Never edit files.`)],
	hooks: [
		hook(GenerationTask, {
			onYield: (answer) =>
				textOf(answer).includes(DONE)
					? undefined
					: {
							kind: "continue",
							continue: `Look again for anything you missed. Say "${DONE}" when there is nothing left.`,
						},
		}),
	],
});

// ─── 宿主搭建 ───────────────────────────────────────────────────────────────

// Reviewer 在自己的 checkout 里干活，实践中常是 `git worktree add`。
const worktree = await mkdtemp(join(tmpdir(), "pi-durable-review-"));
await writeFile(join(worktree, "user.ts"), "export const name = (user) => user.name;\n");

const faux = fauxProvider({ models: [{ id: "big" }, { id: "small" }] });
const models = createModels();
models.setProvider(faux.provider);
faux.setResponses([
	fauxAssistantMessage(fauxToolCall("read", { path: "user.ts" }), { stopReason: "toolUse" }),
	fauxAssistantMessage("1. `name` does not handle a missing user."),
	fauxAssistantMessage(`2. \`user\` has no type. ${DONE}`),
]);

const registry = createRegistry();
registry.install(CodingTools);
registry.install(Reviewer);
const harness = await Harness.open(
	new MemoryStorage(),
	// 主 agent 默认只选 CodingTools；reviewer 自己 opt-in。
	{
		models,
		registry,
		settings: { extensions: [CodingTools] },
		env: ({ cwd = process.cwd() }) => new NodeExecutionEnv({ cwd }),
	},
	context,
);
await harness.root(context, { agent: { model: { provider: "faux", modelId: "big" } } });

// Reviewer 是什么全写在它自己的 conversation 上：模型、扩展顺序、仅 read、目录。
// 重启后这些仍在。
const reviewer = await harness.createConversation(
	{
		ownership: { kind: "ownerless" },
		agent: {
			model: { provider: "faux", modelId: "small" },
			extensions: [CodingTools, Reviewer],
			tools: [createReadTool()],
			cwd: worktree,
		},
	},
	context,
);
const agent = await reviewer.agent(context);
console.log(
	"reviewer:",
	agent.model?.modelId,
	agent.extensions.map((extension) => extension.name),
	agent.tools.map((tool) => tool.name),
	agent.cwd === worktree,
);

await (await reviewer.submit({ type: "input", content: "Review user.ts." }, context)).wait(context);
const page = await reviewer.entries({}, 20, undefined, context);
for (const entry of [...page.items].reverse()) {
	const message = entry.model?.[0];
	if (message?.role === "user") console.log(">", message.content);
	if (AssistantEntry.is(entry) && textOf(message as AssistantMessage) !== "") {
		console.log("reviewer:", textOf(message as AssistantMessage));
	}
}

await harness.close(context);
await rm(worktree, { recursive: true, force: true });
