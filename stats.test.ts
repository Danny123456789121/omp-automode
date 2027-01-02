import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { record, totals } from "./stats.ts";

const root = mkdtempSync(join(tmpdir(), "automode-stats-test-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const zero = { checks: 0, blocks: 0, failed: 0, scans: 0, classifier: 0, scanner: 0 };

test("a missing file gives zeros", () => {
	expect(totals(join(root, "missing.db"))).toEqual({ main: zero, sub: zero });
});

test("additions accumulate, main and sub apart", () => {
	const path = join(root, "add.db");
	record(path, "main", { checks: 1, blocks: 1, failed: 1, classifier: 0.25 });
	record(path, "main", { checks: 1, classifier: 0.5 });
	record(path, "sub", { scans: 1, scanner: 0.125 });
	expect(totals(path)).toEqual({
		main: { ...zero, checks: 2, blocks: 1, failed: 1, classifier: 0.75 },
		sub: { ...zero, scans: 1, scanner: 0.125 },
	});
});

test("two processes adding at once lose nothing", async () => {
	const path = join(root, "parallel.db");
	const script = join(root, "add.ts");
	writeFileSync(
		script,
		`import { record } from ${JSON.stringify(join(import.meta.dir, "stats.ts"))};
for (let i = 0; i < 200; i++) record(${JSON.stringify(path)}, "main", { checks: 1 });`,
	);
	const children = [1, 2].map(() => Bun.spawn([process.execPath, script], { stderr: "inherit" }));
	expect(await Promise.all(children.map(child => child.exited))).toEqual([0, 0]);
	expect(totals(path).main.checks).toBe(400);
}, 60_000);
