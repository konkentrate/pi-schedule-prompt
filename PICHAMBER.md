# PiChamber additions in this fork

This is a fork of [`tintinweb/pi-schedule-prompt`](https://github.com/tintinweb/pi-schedule-prompt)
that keeps upstream behaviour and adds a PiChamber UI plus a small always-on
runner. Everything added is opt-in: under plain `pi` the extension behaves
exactly like upstream (only the keeper is shared, and only if you configure it).

## What changes

| | upstream | here |
|---|---|---|
| `schedule_prompt` tool, cron/once/interval/idle, inline + `model` subagent | yes | unchanged |
| `/schedule-prompt` TUI + widget under the editor | yes | unchanged |
| **rail panel** in PiChamber ("Schedules"): every project's jobs, next/last run, per-job detail, run history | — | `src/pichamber/` |
| **`/sched`** command: `list`, `refresh`, `enable|disable <id>`, `remove <id>`, `run <id>` | — | `src/pichamber/attach.ts` |
| **chat card** for `schedule_prompt` results, with "Open in panel" | — | `src/pichamber/attach.ts` |
| **run history** (`runs.jsonl`: status, duration, output tail; per-run logs) | only `lastRun`/`runCount` | `src/pichamber/runs.ts` |
| **who owns a chat-bound job**: the opening line of that conversation and when it was last active | — | `src/pichamber/owner.ts` |
| **re-bind in one click**: "Use this chat" / "Keeper mode" | — | `/sched bind`, `/sched keeper` |
| **keeper**: a detached process that fires jobs with no session open | — | `src/keeper.ts` |

Upstream files are untouched except for a four-line hook in `src/index.ts`
(call `setupPichamber()` from `session_start`) and one method added to
`CronScheduler` (`runNow()`), so `git merge upstream/master` stays trivial.

## Ownership: which runner fires a job

A job's `session` field decides, and only one runner ever owns a job:

| Job | Fired by | Effect |
|---|---|---|
| `session: "<id>"` (default, created from a chat) | the extension inside that session | the prompt lands in that chat |
| no `session` — the TUI's "shared" scope | **the keeper** | a headless `pi -p` run in the job's directory |

Why: a Pi session's timers die with its runtime (the daemon disposes an idle
session after five minutes, and releases a folder's sessions immediately), so a
job scheduled further out would almost never fire. The keeper is a plain
detached process, so nothing evicts it.

**The default is keeper.** A session's runtime is disposed after five minutes
idle (and immediately when its folder is released), so a chat-bound job
scheduled further out would almost never fire — anything that close is a
`sleep` the agent can do itself. New jobs therefore get no `session` and belong
to the keeper; bind one to a chat only when you want the result *in* that
conversation (idle jobs, "continue what we were doing", reminders you are
watching for).

`defaultJobScope` in `schedule-prompts-settings.json` still overrides this
(`"session"` to go back to upstream's default). With no `keeper.json` at all
(a host that only runs plain `pi`), unbound jobs keep upstream's behaviour and
fire in whatever session is open.

### Chat jobs are not a life sentence

`session` says *where* a job runs, not which conversation you have to find
again. The panel resolves the owning conversation's first line and last
activity from its session file, and offers:

- **Use this chat** — rebind the job to the chat you are reading (only in the
  job's own folder, since a session can only arm its own project's jobs).
- **Keeper mode** — drop the binding, so the job runs headless on the clock.
- **Run now** on a job bound to another conversation runs it **headless through
  the keeper** instead of refusing: the output lands in the run history, not in
  a chat you may have archived months ago.

If the owning session file is gone entirely, the row says so
("the chat that owned it is gone") and the two buttons above resolve it.

## Configuration

`<agentDir>/schedule-prompts/keeper.json` (agentDir is `~/.pi/agent` unless
`PI_CODING_AGENT_DIR` says otherwise). The file's presence enables the keeper.

```json
{
  "enabled": true,
  "piCli": "/home/pichamber/packages/web/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
  "timeoutSec": 3600,
  "flags": ["-a", "-ns"],
  "historyLimit": 200
}
```

- `piCli` — the CLI the keeper runs jobs with. Falls back to
  `SCHEDULER_PI_CLI`, `PI_CLI`, then the copy resolved next to this package.
- `flags` — extra flags per run. `-a` trusts project files, `-ns` skips skills.
  Do **not** use `--no-extensions`: it also disables provider extensions such as
  `pi-provider-litellm`, leaving Pi with no models.
- `timeoutSec` — per run; SIGTERM, then SIGKILL after 60 s.
- `historyLimit` — how many runs the panel asks for.
- `bind` — address for the dashboard (`127.0.0.1` by default; `0.0.0.0` when a
  quadlet publishes the port).
- `sessions` — what happens to a run's transcript:
  - `"hidden"` (default) — kept under `schedule-prompts/sessions/`, out of
    PiChamber's conversation list;
  - `"visible"` — a normal session in the job's project named
    `job:<name>@<stamp>`, so every run is a browsable conversation (and one
    more row in that project);
  - `"none"` — `--no-session`; only the run history and the per-run log remain.

State lives beside the jobs:

```
<agentDir>/schedule-prompts/
  projects/<sha256(cwd)>.json   jobs (upstream format)
  runs.jsonl                    one record per run, rotated at 512 KB / 2000 lines
  runs/<job>-<stamp>.log        full output of keeper runs
  keeper.json                   config
  keeper.pid / keeper.lock / keeper.state.json
  requests/<jobId>.json         "run now" from the panel to the keeper
```

## The session-free dashboard

A rail panel needs a session to exist. The keeper also serves the **same page**
over plain HTTP, so it can be opened at any time — no session, no folder, no
PiChamber change:

```
http://127.0.0.1:7788/          the page (title "Schedules")
http://127.0.0.1:7788/state.json  the snapshot the page polls every 5 s
POST /action                     {"command":"sched","args":"disable <jobId>"}
```

Open it in PiChamber's **Browser** surface (always on the rail, no session
needed) and keep it as a tab, or bookmark the URL. It is bound to `127.0.0.1`
inside the container on purpose: nothing outside can reach it. The port is
`port` in `keeper.json`.

The extension still declares the same UI as a rail panel for whichever session
you are in; both render `src/pichamber/panel-html.ts` and differ only in how
they get data (`window.pichamber` vs `fetch`).

To open this page in a normal browser, publish the port on the host's loopback
(one quadlet line, `PublishPort=127.0.0.1:7788:7788`) and set `"bind": "0.0.0.0"`
here. A request that did not come from the container's own loopback gets a
**read-only** page — it cannot change jobs — so a web page open in the same
browser cannot disable one behind your back. Actions live inside PiChamber (the
rail panel, or the Browser surface, both of which are loopback).

## Install

Nothing to build: Pi loads `src/index.ts` directly and `bun` runs `src/keeper.ts`
as TypeScript.

```sh
pi remove npm:pi-schedule-prompt        # both register schedule_prompt
pi install https://github.com/konkentrate/pi-schedule-prompt@v0.5.1-pc1
```

For development, `bun install` (or `npm install --include=dev`) once in this
directory, then `pi install /path/to/this/checkout` and `/reload` in a session.

## Keeping up with upstream

```sh
git fetch upstream
git merge upstream/master      # our code is in new files + tiny hooks
```

## Notes and limits

- The keeper starts from the next session that begins after it is not running
  (no systemd, no boot hook). It survives session disposal, tab closes and
  daemon restarts; it dies with the container.
- A keeper run is a real Pi session, named `job:<name>@<stamp>`. Where its
  transcript goes is the `sessions` setting above; `hidden` keeps it out of the
  project's conversation list while still leaving a full transcript on disk.
- Idle jobs (`type: "idle"`) stay session-only: "idle" describes a person, not
  a clock.
- `notify` has no meaning for keeper jobs (there is no chat to wake).

MIT, same as upstream; see `LICENSE`.
