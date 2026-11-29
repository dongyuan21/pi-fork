// 运行一个 durable task。
// 在 packages/durable 下执行：
//   node --conditions=source --experimental-strip-types test/examples/11-tasks.ts
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, defineExtension, defineTask, Harness, MemoryStorage } from "../../src/index.ts";

const context = BACKGROUND_CONTEXT;

// Task 是一个小状态机。每一步之后都会保存 checkpoint（检查点），
// 所以崩溃后再打开会从上次保存的步骤继续。常见写法：先保存「即将做什么」，
// 再去做，最后保存结果。若死在「做了」和「保存结果」之间，该步会重跑，
// 因此必须可安全重复；这里的假支付服务会忽略重复的 key。
const payments = new Map<string, number>();
type PaymentState = { phase: "prepare" } | { phase: "charge"; key: string };
const Payment = defineTask<{ amount: number }, PaymentState, { receipt: number }>({
	name: "example.payment",
	version: 1,
	initial: () => ({ phase: "prepare" }),
	// 每个 phase 一个处理函数。进度必须通过 runtime.commit() 保存：
	// 回调返回下一个 checkpoint 或最终 outcome，并与回调里其它写入同一 commit 落盘。
	phases: {
		prepare: async (task, runtime, taskContext) => {
			await runtime.commit(
				() => ({ status: "running", checkpoint: { phase: "charge", key: `payment-${task.id}` } }),
				taskContext,
			);
		},
		charge: async (task, runtime, taskContext) => {
			const key = task.state.checkpoint.key;
			if (!payments.has(key)) payments.set(key, task.input.amount * 100);
			const receipt = payments.get(key)!;
			await runtime.commit(
				() => ({ status: "terminal", outcome: { status: "completed", result: { receipt } } }),
				taskContext,
			);
		},
	},
	// harness.abortTask() 之后走这里，而不是 phases；由它决定 outcome。
	abort: async (_task, runtime, taskContext) => {
		await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), taskContext);
	},
});

// Extension 带上 task 代码；Harness 按名字在 registry 里查找。
// 直到 resume()，或 waitForTask() 这类会等待进度的调用，才会真正跑起来。
const registry = createRegistry();
registry.install(defineExtension({ name: "payments", tasks: [Payment] }));
const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry }, context);
const root = await harness.root(context);
// 每个 task 都要指明 owner。这个挂在 conversation 上；task 也可以拥有
// 子 task 并等待它们（见 23-child-tasks.ts）。
const paymentId = await root.commit(
	(tx) => tx.createTask(Payment, { amount: 5 }, { ownership: { kind: "conversation" } }),
	context,
);
// 结束的 task record 就是持久化回执；waitForTask() 知道其结果类型。
const paid = await harness.waitForTask(paymentId, context);
console.log("payment outcome:", paid.state.outcome);

await harness.close(context);
