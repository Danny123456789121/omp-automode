# omp-automode

An omp extension that reviews risky tool calls before they run. Read-only tools, ordinary edits inside the project and a few plain commands run directly; destructive things are refused outright; everything else is judged by a model. Text from outside sources (web search, `read` of a URL, MCP tools) is checked for embedded instructions and only ever adds a warning.

![Architecture: static rules allow, deny or pass each tool call to a model classifier; after three denials in a row the user decides; output from outside sources is scanned](docs/architecture.png)

## Start

```
omp -e /path/to/omp-automode/index.ts
```

To load it in every session, add it to `~/.omp/agent/config.yml`:

```yaml
extensions:
  - /path/to/omp-automode/index.ts
```

It starts **on**. Press `alt+u` to switch it on or off. The status line shows `auto: on` or `auto: off`. **No status text means it did not load.** `statusLine.showHookStatus: false` in your omp settings hides it. In Tern, add `status` to `composer.bar` to see it in the composer bar. `/automode status` always works.

`/new` keeps your current setting. A resumed session gets the setting saved in it; if it has none, the current one stays.

## Commands

`/automode on | off | status`, or `alt+u` for on/off. Only you can use them. Typing `/automode ` suggests the arguments. Status shows models, counts and what the extension has cost in this session, with the lifetime values in brackets. Those are stored in `automode-stats.db` beside the config file; deleting that file resets them.

Status also shows one line for subagents: what auto mode spent on them, and how many checks, blocks and scans it did there. The other lines count only the main agent, for both values.

After 3 blocks in a row you are asked whether to run the blocked call once (default: no). The question shows what the call does, why it was blocked and the call itself; the description of what it does comes from the reviewer model. Each subagent has its own count. Its question appears in the main session and names it. Only one question is open at a time; a call blocked meanwhile stays blocked. Without a UI the call is only blocked.

The time to answer a subagent's question is limited by `extensionHandlers.toolCallTimeoutMs` in your omp settings (default 30 seconds). When it runs out, the answer is no. To get 10 minutes, add this to `~/.omp/agent/config.yml`:

```yaml
extensionHandlers:
  toolCallTimeoutMs: 600000
```

omp applies this limit to every extension's `tool_call` handler. The main agent's question has no time limit.

## Other agent sessions

The reviewer lets the agent start, prompt, read and stop other agent sessions. By default it blocks answering another session's approval dialog, running a session with its review off, and giving a session an action that would be blocked here. It clears these only when you asked for that action. A model judges this, so it is not a guarantee.

## Config

Optional `~/.omp/agent/automode.json` (or the file in `OMP_AUTOMODE_CONFIG`), read on each check:

```json
{
	"model": "anthropic/claude-sonnet-5-6",
	"scanModel": "anthropic/claude-haiku-5-5",
	"limits": ["never push to the main branch"],
	"startOn": true
}
```

`startOn: false` makes new omp runs start off. An invalid file starts on. While auto mode is on, an invalid file or unknown model blocks every call that needs review.

## Limits

- Not a sandbox. The model can miss risky calls and block safe ones.
- Some calls the provider refuses even to assess. They are blocked and their input is left out of later reviews. If older calls still get a review refused, it is repeated once without any earlier calls.
- Your own `!` commands are not reviewed.
- `on` and `off` also apply to the session's subagents, except those omp runs in worker threads (possible at 9 or more at once): they are always on, even while auto mode is off, so they cost money and can block calls. Their cost is counted only in the lifetime value and they never ask you. `task.workerThreads: 0` in your omp settings avoids them.
- A subagent cannot see your chat limits, so it may not push, publish or deploy.
- Scanning covers only outside sources, not text a shell command downloads, and at most 200,000 characters.
