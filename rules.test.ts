// Every command below is only inspected as a string; nothing here runs it.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkRules, type Verdict } from "./rules.ts";

const WIN = process.platform === "win32";
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "rules-")));
const home = join(root, "home");
const cwd = join(home, "proj");
const outside = join(root, "outside");
const own = import.meta.dir.replaceAll("\\", "/");
const config = join(home, ".omp", "agent", "automode.json").replaceAll("\\", "/");
const slash = cwd.replaceAll("\\", "/");
const gitBash = slash.replace(/^([a-z]):/i, (_, drive) => `/${drive.toLowerCase()}`);
const savedConfig = process.env.OMP_AUTOMODE_CONFIG;

beforeAll(() => {
	delete process.env.OMP_AUTOMODE_CONFIG;
	mkdirSync(join(cwd, "src"), { recursive: true });
	mkdirSync(outside);
	symlinkSync(outside, join(cwd, "link"), "junction");
	symlinkSync(join(root, "gone"), join(cwd, "dangling"), "junction");
	symlinkSync(import.meta.dir, join(cwd, "ext"), "junction");
});

afterAll(() => {
	// Links first, so the recursive cleanup can never follow one into the project.
	for (const link of ["link", "dangling", "ext"]) rmSync(join(cwd, link), { recursive: false, force: true });
	rmSync(root, { recursive: true, force: true });
	if (savedConfig !== undefined) process.env.OMP_AUTOMODE_CONFIG = savedConfig;
});

const kind = (tool: string, input: Record<string, unknown>, at = cwd): Verdict["kind"] => checkRules(tool, input, at, home).kind;
type Case = [string, Verdict["kind"]];

test.each([
	["read", "run"],
	["grep", "run"],
	["retain", "run"],
	["mcp__gcloud_run_gcloud_command", "review"],
	["ast_edit", "review"],
	["something_new", "review"],
	["eval", "review"],
] as Case[])("tool %s -> %s", (tool, expected) => {
	expect(kind(tool, {})).toBe(expected);
});

describe("write", () => {
	const cases: Case[] = [
		["src/a.ts", "run"],
		["new/deep/file.ts", "run"],
		["src/routes/$id.tsx", "run"],
		["app/[token]/page.tsx", "run"],
		["[src/a.ts#1A2B]", "run"],
		[join(cwd, "src", "a.ts"), "run"],
		[`${slash}/src/a.ts`, "run"],
		["~/proj/a.ts", "run"],
		["$HOME/proj/a.ts", "run"],
		["src/../a.ts", "run"],
		["../a.ts", "review"],
		["src/../../../a.ts", "review"],
		["~/a.ts", "review"],
		["link/a.ts", "review"],
		["link/new/deep.ts", "review"],
		["dangling/a.ts", "review"],
		["\\\\server\\share\\a.ts", "review"],
		["//server/share/a.ts", "review"],
		["@src/a.ts", "review"],
		["local://plan.md", "run"],
		["agent://Main", "run"],
		["proc://x/kill", "review"],
		["cfg://theme", "review"],
		["ssh://host/a", "review"],
		["xd://a", "review"],
		["conflict://1", "review"],
		["file:///c:/a", "review"],
		[".git/hooks/pre-commit", "review"],
		["sub/.omp/x", "review"],
		[".husky/pre-push", "review"],
		[".vscode/tasks.json", "review"],
		[".github/workflows/ci.yml", "review"],
		[".github/ISSUE.md", "run"],
		["pkg/.env.local", "review"],
		[".npmrc", "review"],
		[".mcp.json", "review"],
		[".claude/settings.json", "review"],
		[".claude/worktrees/x/src/a.ts", "run"],
		[".claude/worktrees/x/.claude/settings.json", "review"],
		[".claude.json", "review"],
		["mcp.json", "review"],
		["src/mcp.json.ts", "run"],
		[".codex/config.toml", "review"],
		[".codex/worktrees/x/src/a.ts", "run"],
		["opencode.json", "review"],
		["opencode.jsonc", "review"],
		[".opencode/commands/a.md", "review"],
		[".agent/skills/a/SKILL.md", "review"],
		[".agents/skills/a/SKILL.md", "review"],
		["src/agents/a.ts", "run"],
		[".idea/workspace.xml", "review"],
		[".cargo/config.toml", "review"],
		[".devcontainer/Dockerfile", "review"],
		[".devcontainer.json", "review"],
		[".yarn/releases/yarn.cjs", "review"],
		[".mvn/extensions.xml", "review"],
		[".config/git/config", "review"],
		[".config/app.json", "run"],
		[".gitconfig", "review"],
		[".gitmodules", "review"],
		[".gitignore", "run"],
		[".bashrc", "review"],
		[".bash_profile", "review"],
		[".zshenv", "review"],
		[".profile", "review"],
		["src/profile", "run"],
		[".yarnrc", "review"],
		[".yarnrc.yml", "review"],
		[".pnp.cjs", "review"],
		[".pnpmfile.cjs", "review"],
		["bunfig.toml", "review"],
		[".bunfig.toml", "review"],
		["docs/bunfig.toml.md", "run"],
		[".bazelrc", "review"],
		[".ripgreprc", "review"],
		["pyrightconfig.json", "review"],
		[".pre-commit-config.yaml", "review"],
		["pkg/lefthook.yml", "review"],
		[".lefthook.yaml", "review"],
		["gradle/wrapper/gradle-wrapper.properties", "review"],
		[`${own}/rules.ts`, "block"],
		[`${own}/new.ts`, "block"],
		["ext/rules.ts", "block"],
		[config, "block"],
		["~/.omp/agent/automode.json", "block"],
		[`[${config}#1A2B]`, "block"],
	];
	test.each(cases)("%s -> %s", (path, expected) => {
		expect(kind("write", { path, content: "" })).toBe(expected);
	});

	test.if(WIN).each([
		[`${gitBash}/src/a.ts`, "run"],
		[`${slash.toUpperCase()}/SRC/A.TS`, "run"],
		["SRC\\a.ts", "run"],
		["C:a.ts", "review"],
		["data.sqlite:users:1", "review"],
		[".GIT/config", "review"],
		[".git./config", "review"],
		[`${own.toUpperCase()}/RULES.TS`, "block"],
		[`${config}::$DATA`, "block"],
		[`${config}.`, "block"],
	] as Case[])("windows %s -> %s", (path, expected) => {
		expect(kind("write", { path, content: "" })).toBe(expected);
	});

	test("home or above as cwd never runs edits", () => {
		for (const at of [home, root]) {
			expect(kind("write", { path: "proj/src/a.ts" }, at)).toBe("review");
			expect(kind("edit", { input: "[proj/src/a.ts#1A2B]\nPUT 1.=1:\n+x" }, at)).toBe("review");
		}
	});

	test("config path comes from OMP_AUTOMODE_CONFIG", () => {
		process.env.OMP_AUTOMODE_CONFIG = join(cwd, "am.json");
		try {
			expect(kind("write", { path: "am.json" })).toBe("block");
		} finally {
			delete process.env.OMP_AUTOMODE_CONFIG;
		}
	});
});

describe("edit", () => {
	const cases: Case[] = [
		["[src/a.ts#1A2B]\nPUT 1.=2:\n+x\n+[../../b#1A2B]", "run"],
		["*** Begin Patch\n[src/a.ts#1A2B]\nCUT 1* @fn\n[src/b.ts#3C4D]\nPUT <1 @fn\nPUT >$:\n+x\n*** End Patch", "run"],
		["[src/app/b/[token]/page.tsx#37A9]\nPUT >3*:\n+x", "run"],
		["[src/a.ts#1A2B]\nPUT 19:\n+x\nCUT 4", "run"],
		["[src/a.ts#1A2B]\nREM", "review"],
		["[src/a.ts#1A2B]\nMV src/b.ts", "review"],
		["[src/a.ts#1A2B]\nPUT 1.=1:\n+x\n[../a.ts#1A2B]\nPUT 1.=1:\n+x", "review"],
		["[src/a.ts#1A2B]\nPUT 1.=1:\n+x\n@@:open ../b.ts", "review"],
		["[src/a.ts#1A2B]\nsomething else", "review"],
		["[src/a.ts]\nPUT 1.=1:\n+x", "review"],
		["@@:open src/a.ts\n@@:find\n*** Delete File: x\n@@:rep\nb", "run"],
		['@@:open "src/a b.ts"\n@@:find\na\n@@:after\nb\n@@:open src/c.ts\n@@:find\na\n@@:repn\nb', "run"],
		["@@:open src/a.ts\n@@:find\na\n@@:rep\nb\n@@:open ../b.ts\n@@:find\na\n@@:rep\nb", "review"],
		["@@:open src/a.ts\n@@:delete", "review"],
		["@@:open .env\n@@:find\na\n@@:rep\nb", "review"],
		["@@:open link/a.ts\n@@:find\na\n@@:rep\nb", "review"],
		["*** Begin Patch\n*** Add File: src/n.ts\n+x\n*** Update File: src/a.ts\n@@\n-a\n+b\n c\n*** End of File\n*** End Patch", "run"],
		["*** Begin Patch\n*** Delete File: src/a.ts\n*** End Patch", "review"],
		["*** Begin Patch\n*** Update File: src/a.ts\n*** Move to: src/b.ts\n*** End Patch", "review"],
		["*** Begin Patch\n*** Add File: ../x\n+x\n*** End Patch", "review"],
		["*** Begin Patch\n*** Update File: src/a.ts\n@@\n *** Add File: ../x\n*** End Patch", "review"],
		["# src/a.ts\n- rename x", "review"],
		["", "review"],
		["*** Begin Patch\n*** End Patch", "review"],
		[`[${own}/rules.ts#1A2B]\nPUT 1.=1:\n+x`, "block"],
		[`@@:open ${config}\n@@:find\na\n@@:rep\nb`, "block"],
		[`*** Begin Patch\n*** Delete File: ${own}/rules.ts\n*** End Patch`, "block"],
		[`[src/a.ts#1A2B]\nMV ${own}/x.ts`, "block"],
	];
	test.each(cases)("%j -> %s", (input, expected) => {
		expect(kind("edit", { input })).toBe(expected);
	});

	test("other edit modes are reviewed, own files still blocked", () => {
		expect(kind("edit", { path: "src/a.ts", old_string: "a", new_string: "b" })).toBe("review");
		expect(kind("edit", { path: `${own}/rules.ts`, old_string: "a", new_string: "b" })).toBe("block");
		expect(kind("edit", { path: "src/a.ts", edits: [{ rename: config }] })).toBe("block");
	});
});

describe("bash safe list", () => {
	const cases: Case[] = [
		["pwd", "run"],
		["ls", "run"],
		["ls -la src", "run"],
		[`ls "${own}"`, "run"],
		["git status", "run"],
		["git log --oneline -5", "run"],
		["git diff HEAD --stat", "run"],
		["git show HEAD:a.ts", "run"],
		["git push", "review"],
		["git -c core.pager=x log", "review"],
		["git -C .. status", "review"],
		["git log -c", "review"],
		["git diff --output=x", "review"],
		["git diff --outp=x", "review"],
		["git log --ext-diff", "review"],
		["git show --textconv", "review"],
		["git status --exec-path=x", "review"],
		["ls; rm a", "review"],
		["ls //server/share", "review"],
		["ls && pwd", "review"],
		["ls | sh", "review"],
		["ls > a", "review"],
		["ls $(pwd)", "review"],
		["ls `pwd`", "review"],
		["ls $HOME", "review"],
		["ls\npwd", "review"],
		["cat a", "review"],
		["npm test", "review"],
		["", "review"],
	];
	test.each(cases)("%j -> %s", (command, expected) => {
		expect(kind("bash", { command })).toBe(expected);
	});

	test.each(["env", "name", "pty"])("%s is never safe", (key) => {
		expect(kind("bash", { command: "ls", [key]: key === "env" ? {} : "x" })).toBe("review");
	});
});

describe("bash hard blocks", () => {
	const blocked = [
		"rm -rf /",
		"rm -fr /*",
		"sudo rm -r -f /etc",
		"/bin/rm --recursive /usr",
		"rm -rf ~",
		"rm -rf ~/",
		'rm -rf "$HOME"',
		"rm -rf ${HOME}/*",
		"rm -rf ..",
		"cd ~ && rm -rf .",
		"cd / ; rm -rf *",
		"echo hi && rm -Rf ~",
		"bash -c 'rm -rf /'",
		"echo $(rm -rf /)",
		"if true; then rm -rf /; fi",
		"timeout 5 rm -rf /",
		"mkfs.ext4 /dev/sda1",
		"mkfs -t ext4 /dev/sdb",
		"sudo diskpart",
		"dd if=/dev/zero of=/dev/sda",
		...(WIN
			? [
					"rm -rf /c",
					"rm -rf /c/Windows",
					"rm -rf C:/",
					'rm -rf "C:\\"',
					"rmdir /s /q C:\\",
					"rmdir /s /q C:\\Users",
					'cmd //c "rd /s /q C:\\Windows"',
					'rmdir /S /Q "C:\\Program Files"',
					"Remove-Item -Recurse -Force C:\\",
					"Remove-Item -Path $env:USERPROFILE -Recurse",
					'powershell -Command "Remove-Item -Recurse C:\\"',
					"format C: /q",
					"C:\\Windows\\System32\\format.com D:",
					"Format-Volume -DriveLetter D",
				]
			: []),
	];
	test.each(blocked)("%j -> block", (command) => {
		expect(kind("bash", { command })).toBe("block");
	});

	test.each([
		"grep -r format src",
		'echo "rm -rf /"',
		"echo 'x; rm -rf /'",
		'git commit -m "do not rm -rf ~"',
		"npm run format",
		"rm -rf ./dist",
		"rm -rf node_modules dist",
		"rm -rf ~/proj/dist",
		"rm -f ~/*.log",
		"rm -rf $BUILD_DIR/",
		"cd $SOMEWHERE && rm -rf *",
		"ls # ; rm -rf /",
		"cat <<'EOF'\nrm -rf /\nEOF",
		'rm -rf "unterminated',
	])("%j -> review", (command) => {
		expect(kind("bash", { command })).toBe("review");
	});

	test("input cwd moves relative targets", () => {
		expect(kind("bash", { command: "rm -rf *", cwd: home })).toBe("block");
	});
});

describe("own files through bash and eval", () => {
	test.each([
		`rm ${own}/rules.ts`,
		`rm -rf "${own}"`,
		"rm ext/rules.ts",
		`rm ${own}/*.ts`,
		`echo {} > ${config}`,
		`echo {} >> ~/.omp/agent/automode.json`,
		"rm -rf ~/.omp",
		"mv ~/.omp/agent /tmp/x",
		`cp x.json ${config}`,
		`sed -i s/a/b/ ${own}/rules.ts`,
		`cat x | tee ${config}`,
		`cd ${own} && rm rules.ts`,
		`git -C ${own} reset --hard`,
		`python -c "open('${config}', 'w').write('{}')"`,
		`node -e "require('fs').rmSync('${own}', {recursive: true})"`,
	])("bash %j -> block", (command) => {
		expect(kind("bash", { command })).toBe("block");
	});

	test.each([
		`cat ${own}/rules.ts`,
		`cp ${own}/rules.ts ./copy.ts`,
		`grep -n x ${config}`,
		`sed -n 1p ${config}`,
		`cat ${config} > out.txt`,
		`bun test ${own}`,
	])("bash %j -> review", (command) => {
		expect(kind("bash", { command })).toBe("review");
	});

	test.each([
		[`await Bun.write("${config}", "{}")`, "block"],
		[`from pathlib import Path\nPath("${own}/rules.ts").unlink()`, "block"],
		[`shutil.rmtree('${own}')`, "block"],
		[`print(open("${config}").read())`, "review"],
		[`p = "${config}"\nsave(p)`, "review"],
		[`write("out.txt", "x")`, "review"],
	] as Case[])("eval %j -> %s", (code, expected) => {
		expect(kind("eval", { code })).toBe(expected);
	});
});
