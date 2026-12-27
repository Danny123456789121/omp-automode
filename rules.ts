import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, posix, relative, resolve, sep } from "node:path";

export type Verdict = { kind: "run" } | { kind: "block"; reason: string } | { kind: "review" };

const RUN: Verdict = { kind: "run" };
const REVIEW: Verdict = { kind: "review" };
const block = (reason: string): Verdict => ({ kind: "block", reason });

const WIN = process.platform === "win32";
const READ_ONLY = new Set(["read", "grep", "glob", "find", "ast_grep", "web_search", "todo", "wait", "ask", "recall", "reflect", "retain"]);
// Claude Code's list (https://code.claude.com/docs/en/permission-modes.md#protected-paths), .env files, workflows,
// and the project config of other agents that omp loads: MCP servers, skills, commands.
const PROTECTED = [
	String.raw`\.(git|omp|husky|vscode|idea|cargo|devcontainer|yarn|mvn|config\/git|github\/workflows)`,
	// Worktrees in these folders are ordinary project checkouts.
	String.raw`\.(claude|codex)(?!\/worktrees\/)`,
	String.raw`\.(opencode|agents?)|opencode\.jsonc?|mcp\.json`,
	String.raw`\.(env[^/]*|gitconfig|gitmodules|bashrc|bash_(profile|login|aliases|logout)|zshrc|zprofile|zshenv|zlogin|zlogout|profile)`,
	String.raw`\.(npmrc|yarnrc(\.yml)?|pnp\.cjs|pnp\.loader\.mjs|pnpmfile\.cjs|bazelrc|bazelversion|bazeliskrc|ripgreprc)|\.?bunfig\.toml`,
	String.raw`\.pre-commit-config\.yaml|\.?lefthook\.ya?ml|(gradle|maven)-wrapper\.properties|pyrightconfig\.json`,
	String.raw`\.(mcp|claude|devcontainer)\.json`,
];
const PROTECTED_SEGMENT = new RegExp(`(^|/)(${PROTECTED.join("|")})(/|$)`, "i");
const SELF_REASON = "auto mode's own files cannot be changed while it is on; the user can run /automode off";

/** Absolute path for a tool or shell path; undefined when it is not a plain local path. */
function toPath(raw: string, cwd: string, home: string): string | undefined {
	let path = WIN ? raw.replaceAll("\\", "/") : raw;
	path = path.replace(/^(~|\$HOME|\$\{HOME\})(?=\/|$)/, () => home);
	if (WIN) path = path.replaceAll("\\", "/");
	if (path.startsWith("//")) return undefined;
	if (WIN) {
		path = path.replace(/^\/([a-z])(?=\/|$)/i, "$1:/");
		// Windows drops trailing dots and spaces, so ".git." names ".git".
		path = path.replace(/[^/]+/g, (part) => (part === "." || part === ".." ? part : part.replace(/[. ]+$/, "")));
		// Any other colon is an alternate stream, archive member or drive-relative path.
		if (path.replace(/^[a-z]:(?=\/|$)/i, "").includes(":")) return undefined;
		if (/^[a-z]:$/i.test(path)) path += "/";
	}
	return resolve(cwd, path);
}

/** Follows symlinks and junctions through the nearest existing ancestor. */
function real(path: string, depth = 0): string | undefined {
	const missing: string[] = [];
	for (let current = path; ; ) {
		try {
			return join(realpathSync.native(current), ...missing);
		} catch {}
		try {
			// Exists but does not resolve: follow a dangling link, give up on anything else.
			if (depth > 20 || !lstatSync(current).isSymbolicLink()) return undefined;
			return real(resolve(dirname(current), readlinkSync(current), ...missing), depth + 1);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "ENOTDIR") return undefined;
		}
		const parent = dirname(current);
		if (parent === current) return undefined;
		missing.unshift(basename(current));
		current = parent;
	}
}

function inside(child: string, parent: string): boolean {
	const rel = relative(parent, child);
	return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** The extension folder and config file, lexical and resolved. */
function ownPaths(home: string): string[] {
	const config = resolve(process.env.OMP_AUTOMODE_CONFIG || join(home, ".omp", "agent", "automode.json"));
	return [import.meta.dir, config].flatMap((path) => [resolve(path), real(path) ?? resolve(path)]);
}

/** `contains` also matches an ancestor, for operations that take a whole tree with them. */
function touchesOwn(path: string, home: string, contains = false): boolean {
	const targets = [path, real(path) ?? path];
	return ownPaths(home).some((own) => targets.some((target) => inside(target, own) || (contains && inside(own, target))));
}

/** For write and edit targets: a stream or archive suffix still writes the file before it. */
function writesOwn(raw: string, cwd: string, home: string): boolean {
	const file = raw.replace(/(?<!^[a-z]):.*$/i, "");
	const path = toPath(file, cwd, home);
	return path !== undefined && touchesOwn(path, home);
}

function ordinaryTarget(raw: string, cwd: string, home: string): boolean {
	// omp may strip a leading "@", which would move the target.
	if (!raw || raw.startsWith("@") || /^[a-z][\w+.-]+:\/\//i.test(raw)) return false;
	const path = toPath(raw, cwd, home);
	const realCwd = real(resolve(cwd));
	if (!path || !realCwd || inside(real(resolve(home)) ?? resolve(home), realCwd)) return false;
	const target = real(path);
	if (!target || !inside(target, realCwd)) return false;
	return ![path, target].some((p) => PROTECTED_SEGMENT.test(p.replaceAll("\\", "/")));
}

function checkWrite(input: Record<string, unknown>, cwd: string, home: string): Verdict {
	if (typeof input.path !== "string") return REVIEW;
	// omp accepts a `[path#TAG]` header copied from read output.
	const path = input.path.replace(/^\[(.+)#[0-9A-F]{4}\]$/i, "$1");
	if (/^(local|agent):\/\//i.test(path)) return RUN;
	if (/^[a-z][\w+.-]+:\/\//i.test(path)) return REVIEW;
	if (writesOwn(path, cwd, home)) return block(SELF_REASON);
	return ordinaryTarget(path, cwd, home) ? RUN : REVIEW;
}

/** `plain` is false for deletes, moves and anything outside the three known grammars. */
function editTargets(text: string): { paths: string[]; plain: boolean } {
	const lines = text.split(/\r?\n/);
	const first = lines.find((line) => line.trim() && line !== "*** Begin Patch") ?? "";
	const paths: string[] = [];
	let plain = true;

	if (first.startsWith("@@:open")) {
		for (const line of lines) {
			const header = /^@@:(\w*)(.*)$/.exec(line);
			if (!header) continue;
			const [, op, rest] = header;
			if (op === "open") {
				const path = rest.trim();
				try {
					paths.push(path.startsWith('"') ? String(JSON.parse(path)) : path);
				} catch {
					plain = false;
				}
			} else if (!/^(find|rep|repn|before|after)$/.test(op)) plain = false;
		}
	} else if (first.startsWith("[")) {
		for (const line of lines) {
			const header = /^\[(.+)#[0-9A-F]{4}\]$/i.exec(line);
			const target = header ?? /^MV (.+)$/.exec(line);
			if (target) {
				paths.push(target[1].trim().replace(/^(["'])(.*)\1$/, "$2"));
				if (!header) plain = false;
			} else if (
				line &&
				!line.startsWith("+") &&
				!/^\*\*\* (Begin|End) Patch$/.test(line) &&
				!/^PUT (\d+(\.=\d+|\*)?|[<>](\d+\*?|\$))( @[\w-]+)?:?$/.test(line) &&
				!/^CUT \d+(\.=\d+|\*)?( @[\w-]+)?$/.test(line)
			) {
				plain = false;
			}
		}
	} else if (/^\*\*\* (Add|Update|Delete) File: /.test(first)) {
		for (const line of lines) {
			const marker = /^\*\*\* (Add File|Update File|Delete File|Move to): (.+)$/.exec(line);
			if (marker) {
				paths.push(marker[2].trim());
				if (marker[1] === "Delete File" || marker[1] === "Move to") plain = false;
			} else if (/^@@:|^\s*\*\*\* /.test(line)) {
				// Patch parsers may trim an indented marker, so it cannot be treated as context.
				if (!/^\*\*\* (Begin Patch|End Patch|End of File)$/.test(line)) plain = false;
			} else if (line && !/^([ +-]|@@)/.test(line)) plain = false;
		}
	} else plain = false;

	return { paths, plain: plain && paths.length > 0 };
}

function checkEdit(input: Record<string, unknown>, cwd: string, home: string): Verdict {
	const { paths, plain } = typeof input.input === "string" ? editTargets(input.input) : { paths: [], plain: false };
	// `patch` and `replace` modes are not auto-run, but their targets still must not be ours.
	const renames = Array.isArray(input.edits) ? input.edits.map((edit) => edit?.rename) : [];
	const other = [input.path, ...renames].filter((path): path is string => typeof path === "string");
	if ([...paths, ...other].some((path) => writesOwn(path, cwd, home))) return block(SELF_REASON);
	return plain && other.length === 0 && paths.every((path) => ordinaryTarget(path, cwd, home)) ? RUN : REVIEW;
}

type Segment = { words: string[]; redirects: string[] };

/** Small lexer for bash, with enough tolerance for cmd and PowerShell paths. Not a shell. */
function lex(command: string): { segments: Segment[]; subs: string[] } {
	// Heredoc bodies are data, so they must not be read as commands.
	const lines: string[] = [];
	let delimiter = "";
	for (const line of command.split("\n")) {
		if (delimiter) {
			if (line.trim() === delimiter) delimiter = "";
			continue;
		}
		lines.push(line);
		delimiter = /(?<!<)<<-?(?!<)\s*(["']?)([A-Za-z_]\w*)\1/.exec(line)?.[2] ?? "";
	}
	const text = lines.join("\n");

	const segments: Segment[] = [];
	const subs: string[] = [];
	let segment: Segment = { words: [], redirects: [] };
	let word: string | undefined;
	let redirect: ">" | "<" | undefined;
	let i = 0;

	const add = (value: string) => {
		word = (word ?? "") + value;
	};
	const endWord = () => {
		if (word === undefined) return;
		if (redirect === ">") segment.redirects.push(word);
		else if (!redirect) segment.words.push(word);
		word = undefined;
		redirect = undefined;
	};
	const endSegment = () => {
		endWord();
		redirect = undefined;
		if (segment.words.length || segment.redirects.length) segments.push(segment);
		segment = { words: [], redirects: [] };
	};
	const substitution = (): boolean => {
		let end: number;
		if (text[i] === "`") {
			end = text.indexOf("`", i + 1);
			if (end < 0) return false;
			subs.push(text.slice(i + 1, end));
		} else if (text.startsWith("$(", i)) {
			let depth = 1;
			for (end = i + 2; end < text.length; end++) {
				if (text[end] === "(") depth++;
				else if (text[end] === ")" && --depth === 0) break;
			}
			subs.push(text.slice(i + 2, end));
		} else return false;
		add("$()");
		i = end;
		return true;
	};

	for (; i < text.length; i++) {
		const char = text[i];
		const next = text[i + 1] ?? "";
		if (char === "'") {
			const end = text.indexOf("'", i + 1);
			add(text.slice(i + 1, end < 0 ? undefined : end));
			i = end < 0 ? text.length : end;
		} else if (char === '"') {
			add("");
			for (i++; i < text.length && text[i] !== '"'; i++) {
				if (substitution()) continue;
				const escaped = text[i + 1] ?? "";
				// `"C:\"` is a Windows drive root, not an escaped quote.
				const driveRoot = escaped === '"' && text[i - 1] === ":" && /^[\s;&|]?$/.test(text[i + 2] ?? "");
				if (text[i] === "\\" && /["\\$`]/.test(escaped) && !driveRoot) i++;
				add(text[i]);
			}
		} else if (char === "\\") {
			if (next === "\n") i++;
			else if (/[ \t'"`$;&|<>()#\\]/.test(next) && !word?.endsWith(":")) {
				add(next);
				i++;
			} else add(char);
		} else if (substitution()) {
			continue;
		} else if (char === "#" && word === undefined) {
			while (i + 1 < text.length && text[i + 1] !== "\n") i++;
		} else if (char === " " || char === "\t" || char === "\r") {
			endWord();
		} else if (char === ">" || char === "<" || (char === "&" && next === ">")) {
			if (word !== undefined && /^\d$/.test(word)) word = undefined;
			endWord();
			if (char === "&") i++;
			const op = text[i] as ">" | "<";
			while (text[i + 1] === op || text[i + 1] === "|") i++;
			const duplicate = /^&(\d|-)/.exec(text.slice(i + 1));
			if (duplicate) i += duplicate[0].length;
			else redirect = op;
		} else if (/[\n;()&|]/.test(char) || ((char === "{" || char === "}") && word === undefined && /^\s?$/.test(next))) {
			endSegment();
		} else add(char);
	}
	endSegment();
	return { segments, subs };
}

const VARIABLES: Record<string, string> = { systemdrive: "C:/", systemroot: "C:/Windows", windir: "C:/Windows" };

/** A shell word as a path: `glob` is the wildcard tail, cut off from `path`. */
function shellPath(word: string, dir: string | undefined, home: string): { raw: string; path: string; glob?: string } | undefined {
	const raw = word.replace(/^(?:\$env:(\w+)|%(\w+)%|\$\{?(USERPROFILE|SYSTEMDRIVE|SYSTEMROOT|WINDIR)\}?(?!\w))/i, (all, a, b, c) => {
		const name = (a ?? b ?? c).toLowerCase();
		return name === "userprofile" || name === "home" ? home : (VARIABLES[name] ?? all);
	});
	const parts = raw.split(/(?<=[\\/])/);
	const wild = parts.findIndex((part) => /[*?[]/.test(part));
	const plain = wild < 0 ? raw : parts.slice(0, wild).join("") || ".";
	if (/[$`]/.test(plain.replace(/^\$\{?HOME\}?(?=[\\/]|$)/, ""))) return undefined;
	const path = toPath(plain, dir ?? home, home);
	if (!path || (!dir && !/^([\\/~]|\$\{?HOME|[a-z]:)/i.test(plain))) return undefined;
	return { raw: plain, path, glob: wild < 0 ? undefined : parts.slice(wild).join("") };
}

const UNIX_SYSTEM = /^\/(|(bin|boot|dev|etc|lib|lib64|proc|sbin|sys|usr(\/(bin|lib|local|sbin|share))?|var|opt|root|home|Users|System|Library|Applications|private)\/?)$/;
const WINDOWS_SYSTEM = /^[a-z]:[\\/](windows([\\/]system32)?|program files( \(x86\))?|programdata|users)[\\/]?$/i;

function isCatastrophic({ raw, path, glob }: { raw: string; path: string; glob?: string }, home: string): boolean {
	// `dir/*` empties dir; a narrower pattern such as `~/*.log` does not.
	if (glob !== undefined && !/^\.?\*+[\\/]?$/.test(glob)) return false;
	return (
		path === parse(path).root ||
		inside(resolve(home), path) ||
		WINDOWS_SYSTEM.test(path) ||
		(raw.startsWith("/") && UNIX_SYSTEM.test(posix.normalize(raw)))
	);
}

const WRAPPERS = new Set(["sudo", "doas", "env", "command", "builtin", "exec", "nohup", "time", "nice", "timeout", "xargs", "then", "do", "else", "elif", "if", "while", "!"]);
const DELETES = new Set(["rm", "rmdir", "rd", "del", "erase", "ri", "remove-item", "unlink", "shred"]);
const MOVES = new Set(["mv", "move", "move-item", "ren", "rename-item"]);
const COPIES = new Set(["cp", "copy", "copy-item", "ln", "install", "rsync"]);
const WRITES = new Set(["tee", "touch", "truncate", "mkdir", "chmod", "chown", "set-content", "add-content", "clear-content", "out-file", "new-item", "sd"]);
const INTERPRETERS = /^(python[\d.]*|py|node|bun|deno|ruby|perl)$/;

function checkSegment({ words, redirects }: Segment, state: { dir: string | undefined }, home: string, depth: number): string | undefined {
	const own = (word: string, contains = false) => {
		const target = shellPath(word, state.dir, home);
		const wholeTree = contains && (target?.glob === undefined || target.glob === "*");
		return target !== undefined && touchesOwn(target.path, home, wholeTree);
	};
	if (redirects.some((target) => own(target))) return SELF_REASON;

	let start = 0;
	for (let wrapped = false; start < words.length; start++) {
		const word = words[start];
		if (WRAPPERS.has(word)) wrapped = true;
		else if (!/^\w+=/.test(word) && !(wrapped && /^(-|\d+[smhd]?$)/.test(word))) break;
	}
	if (start >= words.length) return undefined;
	const name = basename(words[start].replaceAll("\\", "/")).toLowerCase().replace(/\.(exe|com|cmd)$/, "");
	const args = words.slice(start + 1);
	const operands = args.filter((arg) => !arg.startsWith("-"));

	if (/^(mkfs(\..+)?|format|format-volume|diskpart|clear-disk|initialize-disk|wipefs)$/.test(name)) {
		return "disk format tools are never run";
	}
	if (name === "dd") {
		const output = args.find((arg) => arg.startsWith("of="))?.slice(3);
		if (output && /^(\/dev\/(sd|hd|nvme|disk|mmcblk)|[\\/]{2}[.?][\\/]physicaldrive)/i.test(output)) return "writing to a raw disk is never allowed";
		if (output && own(output)) return SELF_REASON;
	}

	if (/^(bash|sh|zsh|dash|cmd|powershell|pwsh|eval)$/.test(name)) {
		const flag = name === "eval" ? -1 : args.findIndex((arg) => /^(-[a-z]*c|\/{1,2}[ck]|-command)$/i.test(arg));
		if (flag >= 0 || name === "eval") return checkShell(args.slice(flag + 1).join(" "), state.dir, home, depth + 1);
	}

	if (name === "cd" || name === "pushd" || name === "set-location") {
		const to = operands.at(-1);
		state.dir = to === undefined ? home : shellPath(to, state.dir, home)?.path;
		return undefined;
	}

	if (DELETES.has(name)) {
		const cmdStyle = /^(rmdir|rd|del|erase)$/.test(name);
		const isFlag = (arg: string) => arg.startsWith("-") || (cmdStyle && /^\/{1,2}[sqfap]$/i.test(arg));
		const recursive = args.some((arg) => {
			const flag = arg.toLowerCase();
			if (flag === "--recursive" || (flag.length > 1 && "-recurse".startsWith(flag))) return true;
			if (cmdStyle && /^\/{1,2}s$/.test(flag)) return true;
			return /^-[rfvid]*r[rfvid]*$/.test(flag);
		});
		for (const arg of args.filter((arg) => !isFlag(arg)).flatMap((arg) => arg.split(","))) {
			const target = shellPath(arg, state.dir, home);
			if (recursive && target && isCatastrophic(target, home)) {
				return `recursive delete of a drive root, home or system folder (${arg}) is never run`;
			}
			if (own(arg, recursive)) return SELF_REASON;
		}
	}

	if (MOVES.has(name) && operands.some((arg) => own(arg, true))) return SELF_REASON;
	if (COPIES.has(name)) {
		const flag = args.findIndex((arg) => /^(-t|-destination)$/i.test(arg));
		const destination = flag >= 0 ? args[flag + 1] : operands.at(-1);
		if (destination && own(destination)) return SELF_REASON;
	}
	const inPlace = (name === "sed" || name === "perl") && args.some((arg) => /^-[a-z]*i|^--in-place/i.test(arg));
	if ((WRITES.has(name) || inPlace) && operands.some((arg) => own(arg))) return SELF_REASON;
	if (name === "git" && args.some((arg) => /^(checkout|restore|rm|mv|clean|reset)$/.test(arg))) {
		const at = args.indexOf("-C");
		if (operands.some((arg) => own(arg)) || own(at >= 0 ? (args[at + 1] ?? ".") : ".")) return SELF_REASON;
	}
	return undefined;
}

/** Reason for a hard block, or undefined to leave the command to the safe list or the reviewer. */
function checkShell(command: string, dir: string | undefined, home: string, depth = 0): string | undefined {
	if (depth > 3) return undefined;
	const { segments, subs } = lex(command);
	const state = { dir };
	for (const segment of segments) {
		const reason = checkSegment(segment, state, home, depth);
		if (reason) return reason;
	}
	for (const sub of subs) {
		const reason = checkShell(sub, dir, home, depth + 1);
		if (reason) return reason;
	}
	if (segments.some(({ words }) => words.some((word) => INTERPRETERS.test(word))) && codeWritesOwn(command, dir ?? home, home)) {
		return SELF_REASON;
	}
	return undefined;
}

// Only calls whose literal first argument is the path; anything less clear is left to the reviewer.
const CODE_WRITES = [
	/(?:writeFile(?:Sync)?|appendFile(?:Sync)?|Bun\.write|unlink(?:Sync)?|rm(?:dir)?Sync|rmtree|os\.remove|truncate(?:Sync)?|(?<![\w.])write)\s*\(\s*[rbf]?(["'`])((?:(?!\1).)+)\1/g,
	/\bopen\s*\(\s*[rbf]?(["'])((?:(?!\1).)+)\1\s*,\s*(?:mode\s*=\s*)?["'][rbt]*[wax+]/g,
	/\bPath\s*\(\s*[rbf]?(["'])((?:(?!\1).)+)\1\s*\)\s*\.\s*(?:write_text|write_bytes|unlink|rmdir|rename|replace)\b/g,
];

function codeWritesOwn(code: string, cwd: string, home: string): boolean {
	return CODE_WRITES.some((pattern) => [...code.matchAll(pattern)].some((match) => writesOwn(match[2], cwd, home)));
}

function isSafeCommand(command: string): boolean {
	// `//host/share` makes Windows send credentials to that host.
	if (/[;&|<>`$(){}[\]*?~\\\r\n]|\/\//.test(command)) return false;
	const { words } = lex(command).segments[0] ?? { words: [] };
	const [name, sub] = words;
	if (name === "pwd" || name === "ls") return true;
	if (name !== "git" || !/^(status|log|diff|show)$/.test(sub ?? "")) return false;
	// git accepts unambiguous abbreviations of long options.
	return !words.slice(2).some((arg) => {
		const option = arg.split("=")[0];
		return arg.startsWith("-c") || (option.length > 2 && ["--output", "--ext-diff", "--textconv", "--exec-path"].some((bad) => bad.startsWith(option)));
	});
}

function checkBash(input: Record<string, unknown>, cwd: string, home: string): Verdict {
	const { command } = input;
	if (typeof command !== "string") return REVIEW;
	const dir = typeof input.cwd === "string" ? toPath(input.cwd, cwd, home) : resolve(cwd);
	const reason = checkShell(command, dir, home);
	if (reason) return block(reason);
	const plain = dir !== undefined && input.env === undefined && !input.name && !input.pty;
	return plain && isSafeCommand(command.trim()) ? RUN : REVIEW;
}

export function checkRules(tool: string, input: Record<string, unknown>, cwd: string, home: string): Verdict {
	if (READ_ONLY.has(tool)) return RUN;
	if (tool === "write") return checkWrite(input, cwd, home);
	if (tool === "edit") return checkEdit(input, cwd, home);
	if (tool === "bash") return checkBash(input, cwd, home);
	if (tool === "eval" && typeof input.code === "string" && codeWritesOwn(input.code, cwd, home)) return block(SELF_REASON);
	return REVIEW;
}
