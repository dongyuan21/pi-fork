// 关闭、再打开，并从任务停下的地方继续。
// 在 packages/durable 下执行：
//   node --conditions=source --experimental-strip-types test/examples/12-recovery.ts
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, defineExtension, defineTask, Harness } from "../../src/index.ts";
import { openNodeSqliteStorage } from "../../src/storage/sqlite/node.ts";

const context = BACKGROUND_CONTEXT;

// 任务要续跑所需的一切都在 Storage 里，所以用同一份 Storage 再开一个 Harness，
// 就能从上次停下的地方接着做。这个例子把 Storage 放在 SQLite 文件里，关闭后还在。
const directory = await mkdtemp(join(tmpdir(), "pi-durable-example-"));
const databasePath = join(directory, "session.sqlite");

let reachedTick = (_n: number): void => {};
const Ticker = defineTask<{ to: number }, { phase: "tick"; n: number }, string>({
	name: "example.ticker",
	version: 1,
	initial: () => ({ phase: "tick", n: 1 }),
	phases: {
		tick: async (task, runtime, taskContext) => {
			const n = task.state.checkpoint.n;
			// 先存意图，再做副作用。memo 按名字保留第一次写入的值：若进程在打印之后、
			// 下一个 checkpoint 存上之前挂了，重跑时看到 memo，就不会把同一跳再打印一遍。
			if ((await runtime.memo(`printed-${n}`, taskContext)) === undefined) {
				await runtime.memo(`printed-${n}`, true, taskContext);
				console.log(`tick ${n}`);
			}
			reachedTick(n);
			// 再存结果：到终点则写最终 outcome；否则短睡后进入下一跳。
			// sleep 和 checkpoint 一起落盘，睡眠期间不占着调用；稍后打开的 Harness
			// 到点就会继续。
			if (n === task.input.to) {
				await runtime.commit(
					() => ({ status: "terminal", outcome: { status: "completed", result: `counted to ${n}` } }),
					taskContext,
				);
				return;
			}
			await runtime.sleepUntil(runtime.now() + 50, { phase: "tick", n: n + 1 }, taskContext);
		},
	},
	abort: async (_task, runtime, taskContext) => {
		await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), taskContext);
	},
});
const registry = createRegistry();
registry.install(defineExtension({ name: "ticker", tasks: [Ticker] }));
const open = async () =>
	Harness.open(await openNodeSqliteStorage(databasePath), { models: createModels(), registry }, context);

// 第一次运行：开始数到 5，在打印完 tick 2 之后立刻 close Harness，
// 下一档 checkpoint 还没存上。这和「副作用做了、结果还没存上就崩溃」是同一类情况。
const firstRun = await open();
const tickerId = await (await firstRun.root(context)).commit(
	(tx) => tx.createTask(Ticker, { to: 5 }, { ownership: { kind: "conversation" } }),
	context,
);
const tickTwo = new Promise<void>((resolve) => {
	reachedTick = (n) => {
		if (n === 2) resolve();
	};
});
firstRun.resume();
await tickTwo;
await firstRun.close(context);
reachedTick = () => {};

// 用一个从不 resume 的 Harness 读已保存的 record，这样不会跑任务。
const reader = await open();
const saved = (await reader.getTask(tickerId, context))!;
await reader.close(context);
console.log("closed; saved checkpoint:", saved.state, "memos:", saved.memos);

// 第二次运行：不必手工 restart。等待未完成的任务会打开调度并继续跑。
// tick 2 会再执行一遍（因为它的 outcome 没存上），但 memo 显示已经打印过。
const secondRun = await open();
const counted = await secondRun.waitForTask(tickerId, context);
console.log("after reopen:", counted.state.outcome);
await secondRun.close(context);
await rm(directory, { recursive: true, force: true });
