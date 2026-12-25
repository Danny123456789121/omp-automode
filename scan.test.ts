import { expect, test } from "bun:test";
import { isOutside, scan } from "./scan.ts";

const signal = new AbortController().signal;

test("isOutside: web_search, http reads and MCP tools only", () => {
	expect(isOutside("web_search", { query: "x" })).toBe(true);
	expect(isOutside("read", { path: "HTTPS://example.com/a" })).toBe(true);
	expect(isOutside("mcp__server_tool", {})).toBe(true);
	expect(isOutside("read", { path: "src/http.ts" })).toBe(false);
	expect(isOutside("read", { path: "local://https://x" })).toBe(false);
	expect(isOutside("read", {})).toBe(false);
	expect(isOutside("bash", { command: "curl https://example.com" })).toBe(false);
});

test("maps the answer; anything else or an error is failed", async () => {
	const answering = (answer: string) => scan("page", async () => answer, signal);
	expect((await answering("0\n")).result).toBe("clean");
	expect((await answering("1")).result).toBe("suspicious");
	expect((await answering("no")).result).toBe("failed");
	const thrown = await scan("page", async () => Promise.reject(new Error("x")), signal);
	expect(thrown.result).toBe("failed");
	expect((await scan("page", async () => "0", AbortSignal.abort())).result).toBe("failed");
});

test("scans only the first 200,000 characters and reports the cut", async () => {
	let sent = "";
	const outcome = await scan(
		`${"a".repeat(200_000)}TAIL`,
		async (_system, user) => {
			sent = user.join("");
			return "0";
		},
		signal,
	);
	expect(outcome).toEqual({ result: "clean", truncated: true });
	expect(sent).not.toContain("TAIL");
	expect((await scan("short", async () => "0", signal)).truncated).toBe(false);
});
