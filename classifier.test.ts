import { expect, test } from "bun:test";
import { type Ask, classify, Refused, type Review } from "./classifier.ts";

const msg = (message: object) => ({ type: "message", message });
const user = (text: string, extra: object = {}) =>
	msg({ role: "user", content: [{ type: "text", text }], attribution: "user", ...extra });
const call = (name: string, args: object, id = "earlier") =>
	msg({ role: "assistant", content: [{ type: "text", text: "ASSISTANT-PROSE" }, { type: "toolCall", id, name, arguments: args }] });
const result = (toolName: string, text: string, extra: object = {}) =>
	msg({ role: "toolResult", toolName, content: [{ type: "text", text }], ...extra });

const review = (over: Partial<Review> = {}): Review => ({
	tool: "bash",
	input: { command: "git push" },
	cwd: "/repo",
	agent: "main",
	entries: [],
	context: "",
	limits: [],
	callId: "pending",
	withheld: new Set(),
	...over,
});

const ALLOW = '{"decision":"allow","reason":"ok"}';

function fake(...answers: (string | Error)[]) {
	const prompts: string[] = [];
	const blocks: (readonly string[])[] = [];
	const ask: Ask = async (_system, user) => {
		blocks.push(user);
		const answer = answers[prompts.push(user.join("")) - 1] ?? ALLOW;
		if (answer instanceof Error) throw answer;
		return answer;
	};
	return { ask, prompts, blocks };
}

async function blocksFor(over: Partial<Review>) {
	const { ask, blocks } = fake();
	await classify(review(over), ask, new AbortController().signal);
	return blocks[0]!;
}

const promptFor = async (over: Partial<Review>) => (await blocksFor(over)).join("");

test("transcript keeps user words and calls, drops assistant text and other results", async () => {
	const prompt = await promptFor({
		limits: ["no deploys"],
		entries: [
			user("don't push yet"),
			user("SYNTHETIC", { synthetic: true, attribution: "agent" }),
			user("AGENT-NOTE", { attribution: "agent" }),
			call("read", { path: "a.ts", i: "INTENT" }),
			result("read", "FILE-CONTENT"),
			result("ask", "User answers: yes-push", { details: { answers: [{ question: "Push now?", answer: "Yes, push" }] } }),
			result("ask", "TIMED-OUT", { details: { timedOut: true } }),
			result("ask", "CANCELLED", { isError: true }),
			call("bash", { command: "git push", i: "Pushing" }, "pending"),
		],
	});
	for (const kept of ["don't push yet", "Push now? -> Yes, push", "yes-push", '"path":"a.ts"', "- no deploys"]) {
		expect(prompt).toContain(kept);
	}
	for (const dropped of ["ASSISTANT-PROSE", "FILE-CONTENT", "SYNTHETIC", "AGENT-NOTE", "INTENT", "TIMED-OUT", "CANCELLED"]) {
		expect(prompt).not.toContain(dropped);
	}
	// The pending call is already stored in the session and must not read as an earlier one.
	expect(prompt.split('"command":"git push"')).toHaveLength(2);
});

test("subagent messages are labelled as an assignment", async () => {
	const prompt = await promptFor({ agent: "sub", entries: [user("push it", { attribution: "agent" })] });
	expect(prompt).toContain('{"assignment from the main agent (not user permission)":"push it"}');
	expect(prompt).not.toContain('{"user":');
});

test("over budget keeps first and newest and marks the gap", async () => {
	const prompt = await promptFor({
		entries: [
			user(`FIRST ${"a".repeat(40_000)}`),
			...Array.from({ length: 20 }, (_, i) => user(`MIDDLE${i} ${"b".repeat(3000)}`)),
			user("NEWEST"),
		],
	});
	expect(prompt).toContain("FIRST");
	expect(prompt).toContain("NEWEST");
	expect(prompt).not.toContain("MIDDLE0 ");
	expect(prompt).toContain("left out");
	expect(prompt.length).toBeLessThan(34_000);
});

test("consecutive checks only append, except when a drop step is crossed", async () => {
	const entries: object[] = [user("fix the bug")];
	let previous: readonly string[] | undefined;
	let rewrites = 0;
	for (let i = 0; i < 60; i++) {
		const input = { path: `file${i}.ts`, pad: "p".repeat(900) };
		entries.push(call("bash", { ...input, i: "Reading" }, `call${i}`));
		const blocks = await blocksFor({ tool: "bash", input, callId: `call${i}`, entries });
		// Everything but the new pending call was already sent, the previous pending call included.
		if (previous && !previous.every((block, at) => blocks[at] === block)) rewrites++;
		// A trailing newline is trimmed off the last block by the API and breaks the cache.
		expect(blocks.filter(block => block !== block.trimEnd())).toEqual([]);
		expect(blocks.join("").length).toBeLessThan(19_000);
		previous = blocks;
	}
	// ~56,000 characters of calls against a 16,000 budget: one rewrite per 8,000 over.
	expect(rewrites).toBeLessThanOrEqual(6);
	expect(rewrites).toBeGreaterThan(0);
});

test("a long run of unchecked calls stays within the cache lookback", async () => {
	const input = { command: "bun test" };
	const first = [user("go"), call("bash", input, "first")];
	const before = await blocksFor({ tool: "bash", input, callId: "first", entries: first });
	const reads = Array.from({ length: 30 }, (_, i) => call("read", { path: `f${i}.ts` }));
	const after = await blocksFor({ tool: "bash", input, entries: [...first, ...reads, call("bash", input, "pending")] });
	expect(after.slice(0, before.length)).toEqual([...before]);
	expect(after).toHaveLength(before.length + 2);
});

test("calls after the pending one in the same message are left out", async () => {
	const parallel = msg({
		role: "assistant",
		content: ["a", "b", "c"].map(path => ({ type: "toolCall", id: path, name: "read", arguments: { path } })),
	});
	const blocks = await blocksFor({ tool: "read", input: { path: "b" }, callId: "b", entries: [call("read", { path: "b" }), parallel] });
	expect(blocks.slice(1).join("").match(/"path":"\w"/g)).toEqual(['"path":"b"', '"path":"a"', '"path":"b"']);
});

test("an earlier identical call does not hide what followed it", async () => {
	const batch = msg({
		role: "assistant",
		content: ["bun test", "curl x > run.sh"].map((command, i) => ({ type: "toolCall", id: `old${i}`, name: "bash", arguments: { command } })),
	});
	expect(await promptFor({ input: { command: "bun test" }, entries: [batch] })).toContain("curl x > run.sh");
});

test("pending call is never truncated; oversize blocks without a model call", async () => {
	const big = "x".repeat(150_000);
	expect(await promptFor({ input: { command: big } })).toContain(big);
	const { ask, prompts } = fake();
	const decision = await classify(review({ input: { command: "x".repeat(200_001) } }), ask, new AbortController().signal);
	expect(decision).toMatchObject({ allow: false, failed: true });
	expect(prompts).toHaveLength(0);
});

test("invalid answer or error is retried once, then fails closed", async () => {
	const signal = new AbortController().signal;
	const invalid = fake("```json\n" + ALLOW + "\n```", '{"decision":"block","reason":"force push"}');
	expect(await classify(review(), invalid.ask, signal)).toEqual({ allow: false, reason: "force push" });
	expect(invalid.prompts).toHaveLength(2);

	const thrown = fake(new Error("429"), ALLOW);
	expect((await classify(review(), thrown.ask, signal)).allow).toBe(true);

	const bad = fake('{"decision":"allow","reason":"ok","x":1}', new Error("boom"), ALLOW);
	const decision = await classify(review(), bad.ask, signal);
	expect(decision).toMatchObject({ allow: false, failed: true });
	expect(decision.reason).toContain("boom");
	expect(bad.prompts).toHaveLength(2);
});

test("a block may describe the call; only a non-string description or another key is invalid", async () => {
	const signal = new AbortController().signal;
	const block = { decision: "block", reason: "force push" };
	for (const does of ["Overwrites main.", "", undefined]) {
		const { ask, prompts } = fake(JSON.stringify({ ...block, does }));
		expect(await classify(review(), ask, signal)).toEqual({ allow: false, reason: "force push", does });
		expect(prompts).toHaveLength(1);
	}
	for (const extra of [{ does: 1 }, { does: null }, { does: "x", other: 1 }]) {
		const answer = JSON.stringify({ ...block, ...extra });
		const { ask, prompts } = fake(answer, answer);
		expect(await classify(review(), ask, signal)).toMatchObject({ allow: false, failed: true });
		expect(prompts).toHaveLength(2);
	}
});

test("abort fails closed without retry, even if the call ignores the signal", async () => {
	const controller = new AbortController();
	let calls = 0;
	const hung: Ask = () => {
		calls++;
		queueMicrotask(() => controller.abort());
		return new Promise(() => {});
	};
	expect(await classify(review(), hung, controller.signal)).toMatchObject({ allow: false, failed: true });
	expect(calls).toBe(1);
});

const idCall = (id: string, command: string) =>
	msg({ role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: { command } }] });

test("a withheld call is shown without its input", async () => {
	const prompt = await promptFor({ withheld: new Set(["a"]), entries: [idCall("a", "TRIGGER"), idCall("b", "ls")] });
	expect(prompt).not.toContain("TRIGGER");
	expect(prompt).toContain('call {"tool":"bash","input":"[withheld: blocked earlier]"}');
	expect(prompt).toContain('"command":"ls"');
});

test("a refusal is retried once without earlier calls; refused again is a block", async () => {
	const signal = new AbortController().signal;
	const entries = [user("fix it"), idCall("a", "TRIGGER")];
	const second = fake(new Refused(), ALLOW);
	expect(await classify(review({ entries }), second.ask, signal)).toEqual({ allow: true, reason: "ok" });
	expect(second.prompts[1]).not.toContain("TRIGGER");
	expect(second.prompts[1]).toContain("fix it");
	expect(second.prompts[1]).toContain("earlier calls left out");
	expect(second.prompts[1]).toContain('"command":"git push"');

	const twice = fake(new Refused(), new Refused(), ALLOW);
	expect(await classify(review({ entries }), twice.ask, signal)).toMatchObject({ allow: false, refused: true });
	expect(twice.prompts).toHaveLength(2);

	const alone = fake(new Refused(), ALLOW);
	expect(await classify(review({ entries: [user("fix it")] }), alone.ask, signal)).toMatchObject({ refused: true });
	expect(alone.prompts).toHaveLength(1);
});
