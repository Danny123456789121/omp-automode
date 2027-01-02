import { Database } from "bun:sqlite";

/** `classifier` and `scanner` are in USD. */
export type Counts = { checks: number; blocks: number; failed: number; scans: number; classifier: number; scanner: number };

export type Totals = { main: Counts; sub: Counts };

const none = (): Counts => ({ checks: 0, blocks: 0, failed: 0, scans: 0, classifier: 0, scanner: 0 });

function open(path: string): Database {
	const db = new Database(path, { create: true });
	try {
		// Other omp processes write the same file.
		db.run("PRAGMA busy_timeout = 1000");
		db.run(
			"CREATE TABLE IF NOT EXISTS lifetime (agent TEXT PRIMARY KEY, checks INTEGER, blocks INTEGER, failed INTEGER, scans INTEGER, classifier REAL, scanner REAL) WITHOUT ROWID",
		);
	} catch (error) {
		db.close();
		throw error;
	}
	return db;
}

export function record(path: string, agent: "main" | "sub", add: Partial<Counts>): void {
	using db = open(path);
	using statement = db.prepare(
		"INSERT INTO lifetime VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (agent) DO UPDATE SET checks = checks + excluded.checks, blocks = blocks + excluded.blocks, failed = failed + excluded.failed, scans = scans + excluded.scans, classifier = classifier + excluded.classifier, scanner = scanner + excluded.scanner",
	);
	const { checks, blocks, failed, scans, classifier, scanner } = { ...none(), ...add };
	statement.run(agent, checks, blocks, failed, scans, classifier, scanner);
}

export function totals(path: string): Totals {
	using db = open(path);
	using statement = db.prepare("SELECT * FROM lifetime");
	const result = { main: none(), sub: none() };
	for (const { agent, ...counts } of statement.all() as (Counts & { agent: "main" | "sub" })[]) result[agent] = counts;
	return result;
}
