/**
 * The keeper: an always-on clock for jobs that are not bound to a chat.
 *
 * Why a separate process: a Pi session's extension timers die with the
 * runtime (the daemon disposes an idle session after 5 minutes, and releases a
 * folder's sessions immediately). A detached process is not a session, so
 * nothing evicts it. It lives as long as the container does and is restarted by
 * the next session that starts.
 *
 * Ownership rule: a job with a `session` field belongs to that chat and is
 * fired by the extension inside it; a job **without** one is ours.
 *
 * Run by `bun`: this file imports the TypeScript sources directly, so there is
 * exactly one storage implementation.
 */

import { spawn } from "node:child_process";
import { createServer } from "node:http";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, join } from "node:path";

import { Cron } from "croner";

import { CronStorage } from "./storage.js";
import type { CronJob } from "./types.js";
import { keeperConfig, paths } from "./pichamber/config.js";
import { readAllProjects } from "./pichamber/jobs.js";
import { buildSnapshot, isAlive, readKeeperState } from "./pichamber/snapshot.js";
import { appendRun, readRuns } from "./pichamber/runs.js";
import { PANEL_HTML } from "./pichamber/panel-html.js";
import { isLoopbackAddress } from "./pichamber/network.js";

const HEARTBEAT_MS = 30_000;
const RESCAN_MS = 30_000;
const REQUEST_POLL_MS = 1_000;
const KILL_GRACE_MS = 60_000;
/** A one-shot missed by less than this still runs (catch-up). */
const CATCH_UP_MS = 10 * 60_000;

const startedAt = new Date().toISOString();
const all = paths();
const config = keeperConfig();

/**
 * Its own log file, so `log()` survives however the keeper was started
 * (spawned, by hand, or with stdout ignored).
 */
const log = (message: string): void => {
  const line = `[keeper ${new Date().toISOString()}] ${message}`;
  console.log(line);
  try {
    appendFileSync(all.logFile, `${line}\n`, "utf-8");
  } catch {
    // Logging must never break the keeper.
  }
};

// ---------------------------------------------------------------------------
// Singleton
// ---------------------------------------------------------------------------

const claimLock = (): boolean => {
  mkdirSync(all.root, { recursive: true });
  const attempt = (): boolean => {
    try {
      const fd = openSync(all.lockFile, "wx");
      writeFileSync(all.lockFile, String(process.pid), "utf-8");
      closeSync(fd);
      return true;
    } catch {
      return false;
    }
  };
  if (attempt()) return true;
  let pid = 0;
  try {
    pid = Number.parseInt(readFileSync(all.lockFile, "utf-8").trim(), 10);
  } catch {
    pid = 0;
  }
  if (pid && pid !== process.pid && isAlive(pid)) {
    log(`another keeper is running (pid ${pid}); exiting`);
    return false;
  }
  try {
    unlinkSync(all.lockFile);
  } catch {
    // fall through to the second attempt
  }
  return attempt();
};

const releaseLock = (): void => {
  try {
    if (Number.parseInt(readFileSync(all.lockFile, "utf-8").trim(), 10) === process.pid) unlinkSync(all.lockFile);
  } catch {
    // already gone
  }
};

// ---------------------------------------------------------------------------
// Scheduling state
// ---------------------------------------------------------------------------

interface Armed {
  fingerprint: string;
  stop: () => void;
  nextAt?: number;
}

const armed = new Map<string, Armed>();
const running = new Set<string>();

const fingerprint = (job: CronJob): string => JSON.stringify([
  job.schedule,
  job.type,
  job.enabled,
  job.intervalMs ?? 0,
  job.prompt,
  job.model ?? "",
  job.session ?? "",
]);

/** The pi CLI to run jobs with: `bun <pkg>/<bin>`. */
const piCommand = (): string[] | null => {
  const candidates = [
    config.piCli ?? "",
    process.env.SCHEDULER_PI_CLI ?? "",
    process.env.PI_CLI ?? "",
  ].filter(Boolean);
  try {
    // The CLI ships beside the module the extension was loaded from.
    const require = createRequire(import.meta.url);
    const pkgFile = require.resolve("@earendil-works/pi-coding-agent/package.json");
    const dir = pkgFile.slice(0, pkgFile.lastIndexOf("/"));
    const pkg = JSON.parse(readFileSync(pkgFile, "utf-8")) as { bin?: string | Record<string, string> };
    const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.pi;
    if (bin) candidates.push(join(dir, bin));
  } catch {
    // not resolvable from here
  }
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return [process.execPath, candidate];
  }
  return null;
};

const stamp = (): string => new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "");

const tail = (text: string, max: number): string => {
  const clean = text.replace(/\u001b\[[0-9;]*m/g, "").trim();
  return clean.length > max ? `…${clean.slice(-max)}` : clean;
};

/** Run one job: headless pi, output to its own log, result to the history. */
const fire = (job: CronJob, projectCwd: string, reason: "schedule" | "request"): void => {
  if (running.has(job.id)) {
    log(`${job.name}: still running, skipping this ${reason}`);
    return;
  }
  const store = new CronStorage(projectCwd);
  const command = piCommand();
  if (!command) {
    log(`${job.name}: cannot find the pi CLI (set SCHEDULER_PI_CLI); not running`);
    store.updateJob(job.id, { lastStatus: "error" });
    appendRun({
      at: new Date().toISOString(),
      jobId: job.id,
      jobName: job.name,
      cwd: projectCwd,
      mode: "keeper",
      status: "error",
      error: "pi CLI not found (SCHEDULER_PI_CLI)",
      source: "keeper",
    });
    return;
  }

  running.add(job.id);
  store.updateJob(job.id, { lastStatus: "running" });
  const at = new Date();
  const name = `job:${job.name}@${stamp()}`;
  mkdirSync(all.runsDir, { recursive: true });
  const logName = `${job.name.replace(/[^\w.-]+/g, "_")}-${stamp()}.log`;
  const logPath = join(all.runsDir, logName);
  appendRun({
    at: at.toISOString(),
    jobId: job.id,
    jobName: job.name,
    cwd: projectCwd,
    mode: "keeper",
    ...(job.model ? { model: job.model } : {}),
    status: "running",
    source: "keeper",
    log: logName,
  });

  const flags = ["-p", job.prompt, "--name", name, ...(config.flags ?? ["-a", "-ns"])];
  // Where the run's transcript lives. Operators that can be inspected later are
  // worth keeping, but one session row per run in the project's conversation
  // list is noise, so the default keeps them out of PiChamber's view.
  if ((config.sessions ?? "hidden") === "none") {
    flags.push("--no-session");
  } else if ((config.sessions ?? "hidden") === "hidden") {
    const dir = join(all.root, "sessions");
    mkdirSync(dir, { recursive: true });
    flags.push("--session-dir", dir);
  }
  if (job.model) flags.push("--model", job.model);
  if (job.extensions === false) flags.push("--no-extensions");

  log(`${job.name}: ${reason} -> ${command[0]} ${basename(command[1])} ${flags.slice(0, 3).join(" ")} …`);
  const child = spawn(command[0], [...command.slice(1), ...flags], {
    cwd: projectCwd,
    env: { ...process.env, SCHEDULER_CHILD: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let output = "";
  const collect = (chunk: Buffer): void => {
    const text = chunk.toString("utf-8");
    output = tail(output + text, 4000);
    try {
      writeFileSync(logPath, text, { flag: "a" });
    } catch {
      // A log write must never kill the run.
    }
  };
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);

  const timeoutSec = job.model ? Math.max(config.timeoutSec ?? 3600, 600) : config.timeoutSec ?? 3600;
  let killedByTimeout = false;
  const timer = setTimeout(() => {
    killedByTimeout = true;
    child.kill("SIGTERM");
    setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS).unref?.();
  }, timeoutSec * 1000);
  timer.unref?.();

  const finish = (code: number | null, signal: NodeJS.Signals | null, error?: Error): void => {
    clearTimeout(timer);
    running.delete(job.id);
    const durationMs = Date.now() - at.getTime();
    const latest = store.getJob(job.id);
    const status = error || killedByTimeout || (code !== 0 && code !== null) ? (killedByTimeout ? "killed" : "error") : "success";
    const snippet = tail(output, 600);
    store.updateJob(job.id, {
      lastRun: new Date().toISOString(),
      lastStatus: status === "success" ? "success" : "error",
      runCount: (latest?.runCount ?? job.runCount ?? 0) + 1,
      // A one-shot is spent once it has run.
      ...(job.type === "once" ? { enabled: false } : {}),
    });
    appendRun({
      at: at.toISOString(),
      jobId: job.id,
      jobName: job.name,
      cwd: projectCwd,
      mode: "keeper",
      ...(job.model ? { model: job.model } : {}),
      status,
      durationMs,
      ...(status === "success" ? { output: snippet || "(no output)" } : {}),
      ...(status !== "success"
        ? { error: error?.message ?? (killedByTimeout ? `timed out after ${timeoutSec}s` : `exited with ${signal ?? code}`) }
        : {}),
      source: "keeper",
      log: logName,
    });
    log(`${job.name}: ${status} in ${Math.round(durationMs / 1000)}s (${logPath})`);
  };

  child.on("error", (error) => finish(null, null, error));
  child.on("close", (code, signal) => finish(code, signal));
};

// ---------------------------------------------------------------------------
// Arming
// ---------------------------------------------------------------------------

const unboundJobs = (): Array<{ job: CronJob; cwd: string }> => {
  const out: Array<{ job: CronJob; cwd: string }> = [];
  for (const project of readAllProjects()) {
    if (project.missing) continue;
    for (const job of project.jobs) {
      if (job.session || !job.enabled) continue;
      // "After N minutes idle" is a property of a session's user, not a clock.
      if (job.type === "idle") continue;
      out.push({ job, cwd: project.cwd });
    }
  }
  return out;
};

const arm = (job: CronJob, cwd: string): Armed | null => {
  const run = () => fire(job, cwd, "schedule");
  try {
    if (job.type === "cron") {
      const fields = job.schedule.trim().split(/\s+/).length;
      const cron = new Cron(fields === 5 ? `0 ${job.schedule.trim()}` : job.schedule.trim(), { protect: true }, run);
      const next = cron.nextRun();
      return { fingerprint: fingerprint(job), stop: () => cron.stop(), ...(next ? { nextAt: next.getTime() } : {}) };
    }
    if (job.type === "once") {
      const at = new Date(job.schedule).getTime();
      if (!Number.isFinite(at)) return null;
      const delay = at - Date.now();
      if (delay > 0) {
        const timer = setTimeout(run, delay);
        return { fingerprint: fingerprint(job), stop: () => clearTimeout(timer), nextAt: at };
      }
      if (-delay <= CATCH_UP_MS) {
        log(`${job.name}: overdue by ${Math.round(-delay / 1000)}s, catching up`);
        const timer = setTimeout(run, 500);
        return { fingerprint: fingerprint(job), stop: () => clearTimeout(timer), nextAt: Date.now() + 500 };
      }
      log(`${job.name}: missed by ${Math.round(-delay / 60000)} min, not catching up`);
      new CronStorage(cwd).updateJob(job.id, { enabled: false, lastStatus: "error" });
      return null;
    }
    if (job.type === "interval" && job.intervalMs && job.intervalMs > 0) {
      const timer = setInterval(run, job.intervalMs);
      return { fingerprint: fingerprint(job), stop: () => clearInterval(timer), nextAt: Date.now() + job.intervalMs };
    }
  } catch (error) {
    log(`${job.name}: cannot arm (${String(error)})`);
  }
  return null;
};

/** Re-read every job file and make the armed set match it. */
const rescan = (): void => {
  const wanted = new Map<string, { job: CronJob; cwd: string }>();
  for (const entry of unboundJobs()) wanted.set(entry.job.id, entry);

  for (const [id, current] of [...armed.entries()]) {
    const next = wanted.get(id);
    if (!next) {
      current.stop();
      armed.delete(id);
      log(`${id}: disarmed (gone, disabled, or bound to a chat)`);
      continue;
    }
    if (current.fingerprint !== fingerprint(next.job)) {
      current.stop();
      armed.delete(id);
      const rearmed = arm(next.job, next.cwd);
      if (rearmed) armed.set(id, rearmed);
      log(`${next.job.name}: re-armed (changed)`);
    }
  }
  for (const [id, entry] of wanted) {
    if (armed.has(id)) continue;
    const rearmed = arm(entry.job, entry.cwd);
    if (rearmed) {
      armed.set(id, rearmed);
      log(`${entry.job.name}: armed (${entry.job.type})`);
    }
  }
  writeHeartbeat();
};

// ---------------------------------------------------------------------------
// Requests ("run now" from the panel)
// ---------------------------------------------------------------------------

const drainRequests = (): void => {
  let names: string[] = [];
  try {
    names = readdirSync(all.requestsDir).filter((name) => name.endsWith(".json"));
  } catch {
    return;
  }
  for (const name of names) {
    const file = join(all.requestsDir, name);
    try {
      unlinkSync(file);
    } catch {
      // another tick already took it
    }
    const id = name.replace(/\.json$/, "");
    for (const project of readAllProjects()) {
      const job = project.jobs.find((candidate) => candidate.id === id);
      if (!job) continue;
      if (project.missing) {
        log(`${job.name}: project folder missing, not running`);
        break;
      }
      fire(job, project.cwd, "request");
      break;
    }
  }
};

// ---------------------------------------------------------------------------
// Heartbeat
// ---------------------------------------------------------------------------

const writeHeartbeat = (): void => {
  const payload = {
    pid: process.pid,
    startedAt,
    heartbeatAt: new Date().toISOString(),
    jobs: armed.size,
    cli: piCommand()?.[1] ?? null,
  };
  try {
    mkdirSync(all.root, { recursive: true });
    writeFileSync(all.stateFile, JSON.stringify(payload, null, 2), "utf-8");
  } catch (error) {
    log(`heartbeat failed: ${String(error)}`);
  }
};

// ---------------------------------------------------------------------------
// Its own dashboard, on loopback only
// ---------------------------------------------------------------------------

/**
 * The rail panel needs a session to exist. This does not: a plain page on
 * 127.0.0.1 serves the same HTML with a JSON endpoint, so it can be opened in
 * PiChamber's Browser surface (always on the rail) at any time, with no session
 * and no PiChamber change.
 *
 * Bound to loopback on purpose: nothing outside the container can reach it.
 */
const startDashboard = () => {
  const port = config.port ?? 7788;
  const snapshot = () => buildSnapshot({
    projects: readAllProjects(),
    runs: readRuns(config.historyLimit ?? 200),
    keeper: readKeeperState(),
  });

  const action = (command: string, args: string): string => {
    const [verb, id] = String(args ?? "").trim().split(/\s+/);
    if (verb === "refresh" || !id) return "ok";
    for (const project of readAllProjects()) {
      const job = project.jobs.find((candidate) => candidate.id === id);
      if (!job) continue;
      const store = new CronStorage(project.cwd);
      if (verb === "enable" || verb === "disable") store.updateJob(id, { enabled: verb === "enable" });
      else if (verb === "remove") store.removeJob(id);
      else if (verb === "run") fire(job, project.cwd, "request");
      else return "unknown action";
      rescan();
      return verb;
    }
    return "no such job";
  };

  const bind = config.bind ?? "127.0.0.1";
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    // Only a request that came from the container's own loopback may change
    // anything; a published port gets the page read-only.
    const readOnly = !isLoopbackAddress(request.socket.remoteAddress);
    const send = (status: number, type: string, body: string) => {
      response.writeHead(status, { "content-type": type, "cache-control": "no-store" });
      response.end(body);
    };
    if (request.method === "GET" && url.pathname === "/") {
      return send(200, "text/html; charset=utf-8", PANEL_HTML);
    }
    if (request.method === "GET" && url.pathname === "/state.json") {
      try {
        return send(200, "application/json", JSON.stringify({ ...snapshot(), readOnly }));
      } catch (error) {
        return send(500, "application/json", JSON.stringify({ error: String(error) }));
      }
    }
    if (request.method === "GET" && url.pathname === "/run-log") {
      const name = url.searchParams.get("name") ?? "";
      // Only a plain file name inside runs/.
      if (!/^[\w.@-]+\.log$/.test(name) || name.includes("..")) return send(400, "text/plain", "bad name");
      try {
        const body = readFileSync(join(all.runsDir, name), "utf-8");
        const tail = body.length > 65_536 ? `…(trimmed)\n${body.slice(-65_536)}` : body;
        return send(200, "text/plain; charset=utf-8", tail);
      } catch {
        return send(404, "text/plain", "no such log");
      }
    }
    if (request.method === "POST" && url.pathname === "/action") {
      if (readOnly) return send(403, "application/json", JSON.stringify({ ok: false, readOnly: true }));
      let body = "";
      request.on("data", (chunk) => {
        body += chunk;
        if (body.length > 8_192) request.destroy();
      });
      request.on("end", () => {
        try {
          const parsed = JSON.parse(body || "{}") as { command?: string; args?: string };
          const result = parsed.command === "sched" ? action("sched", parsed.args ?? "") : "unknown command";
          send(200, "application/json", JSON.stringify({ ok: true, result }));
        } catch (error) {
          send(400, "application/json", JSON.stringify({ ok: false, error: String(error) }));
        }
      });
      return;
    }
    send(404, "text/plain", "not found");
  });
  server.on("error", (error) => log(`dashboard not started: ${(error as Error).message}`));
  server.listen(port, bind, () => log(`dashboard on ${bind}:${port}${bind === "127.0.0.1" ? "" : " (read-only from the network)"}`));
  return server;
};

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

if (!claimLock()) process.exit(0);

log(`started (pid ${process.pid}) in ${all.root}`);

/**
 * A run whose terminal record never landed (the keeper was killed, or the
 * container stopped under it) would otherwise show as "running" forever.
 * Close those honestly before taking over the clock.
 */
const closeDanglingRuns = (): void => {
  const runs = readRuns(2_000);
  const byRun = new Map<string, { run: (typeof runs)[number]; jobCwd: string }>();
  for (const run of runs) byRun.set(`${run.jobId}\u0000${run.at}`, { run, jobCwd: run.cwd });
  for (const { run, jobCwd } of byRun.values()) {
    if (run.status !== "running") continue;
    const started = Date.parse(run.at);
    appendRun({
      ...run,
      status: "killed",
      error: "the keeper stopped before this run finished",
      ...(Number.isFinite(started) ? { durationMs: Date.now() - started } : {}),
    });
    try {
      new CronStorage(jobCwd).updateJob(run.jobId, { lastStatus: "error" });
    } catch {
      // the job may be gone; the record still tells the truth
    }
    log(`${run.jobName}: marked interrupted (no terminal record)`);
  }
};

closeDanglingRuns();
writeHeartbeat();
rescan();

// Kept ref'd on purpose: these timers are what keeps the keeper alive.
const dashboard = startDashboard();
const timers = [
  setInterval(rescan, RESCAN_MS),
  setInterval(drainRequests, REQUEST_POLL_MS),
  setInterval(writeHeartbeat, HEARTBEAT_MS),
];

let stopping = false;
const shutdown = (signal: string): void => {
  if (stopping) return;
  stopping = true;
  log(`${signal}: stopping`);
  for (const entry of armed.values()) entry.stop();
  armed.clear();
  dashboard.close();
  for (const timer of timers) clearInterval(timer);
  releaseLock();
  process.exit(0);
};
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("exit", () => releaseLock());
