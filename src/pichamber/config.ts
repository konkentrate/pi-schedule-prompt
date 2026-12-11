/**
 * Where the scheduler keeps everything outside Pi's own job files.
 *
 * All of it sits next to the jobs the extension already owns:
 *
 *   <agentDir>/schedule-prompts/
 *     projects/<sha256(cwd)>.json   jobs (upstream format, untouched)
 *     runs.jsonl                    one record per run (panel history)
 *     runs/<job>-<stamp>.log        full output of keeper runs
 *     keeper.json                   deployment config (presence = keeper enabled)
 *     keeper.pid / keeper.lock / keeper.state.json
 *     requests/<jobId>.json         "run this now" from the panel to the keeper
 *
 * <agentDir> is `~/.pi/agent` unless PI_CODING_AGENT_DIR says otherwise, so in
 * this deployment it resolves to ~/Containers/pichamber/data/pi/agent.
 */

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { getAgentDir } from "@earendil-works/pi-coding-agent";

export interface KeeperConfig {
  /** Present and not false: a keeper owns unbound jobs in this agent dir. */
  enabled: boolean;
  /** Absolute path of the keeper entry (defaults to this package's src/keeper.ts). */
  entry?: string;
  /** Absolute path of the pi CLI the keeper runs jobs with. */
  piCli?: string;
  /** Per-run timeout in seconds (default 3600). */
  timeoutSec?: number;
  /** Extra pi CLI flags for keeper runs. */
  flags?: string[];
  /** How many recent runs the panel asks for (default 200). */
  historyLimit?: number;
  /** Port of the keeper's own dashboard (default 7788). */
  port?: number;
  /**
   * Address the dashboard listens on. `127.0.0.1` (default) keeps it inside the
   * container; `0.0.0.0` lets a quadlet publish it to the host's loopback, where
   * the page is read-only (see network.ts).
   */
  bind?: string;
  /**
   * Where a keeper run's transcript goes.
   * - `"hidden"` (default): written under schedule-prompts/sessions, so the
   *   full transcript is kept but does not appear in PiChamber's session list.
   * - `"visible"`: a normal session in the job's project, named
   *   `job:<name>@<stamp>` (browsable, one row per run).
   * - `"none"`: `--no-session`, no transcript at all; the run history and the
   *   per-run log are all that remain.
   */
  sessions?: "hidden" | "visible" | "none";
}

export interface SchedulerPaths {
  root: string;
  projects: string;
  runsFile: string;
  runsDir: string;
  requestsDir: string;
  configFile: string;
  pidFile: string;
  lockFile: string;
  stateFile: string;
  logFile: string;
}

const root = (): string => join(getAgentDir(), "schedule-prompts");

export const paths = (): SchedulerPaths => {
  const base = root();
  return {
    root: base,
    projects: join(base, "projects"),
    runsFile: join(base, "runs.jsonl"),
    runsDir: join(base, "runs"),
    requestsDir: join(base, "requests"),
    configFile: join(base, "keeper.json"),
    pidFile: join(base, "keeper.pid"),
    lockFile: join(base, "keeper.lock"),
    stateFile: join(base, "keeper.state.json"),
    logFile: join(base, "keeper.log"),
  };
};

let cachedAt = 0;
let cached: KeeperConfig = { enabled: false };

/**
 * Read `keeper.json`. A missing file means "no keeper here" (plain `pi`), which
 * keeps upstream's behaviour: unbound jobs fire in whatever session is open.
 */
export const keeperConfig = (): KeeperConfig => {
  const file = paths().configFile;
  let stamp = 0;
  try {
    stamp = statSync(file).mtimeMs;
  } catch {
    cached = { enabled: false };
    cachedAt = 0;
    return cached;
  }
  if (stamp === cachedAt) return cached;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf-8")) as Partial<KeeperConfig>;
    cached = {
      enabled: parsed.enabled !== false,
      ...(typeof parsed.entry === "string" && parsed.entry ? { entry: parsed.entry } : {}),
      ...(typeof parsed.piCli === "string" && parsed.piCli ? { piCli: parsed.piCli } : {}),
      ...(Number.isInteger(parsed.timeoutSec) ? { timeoutSec: parsed.timeoutSec as number } : {}),
      ...(Array.isArray(parsed.flags) ? { flags: parsed.flags.filter((f) => typeof f === "string") } : {}),
      ...(Number.isInteger(parsed.historyLimit) ? { historyLimit: parsed.historyLimit as number } : {}),
      ...(Number.isInteger(parsed.port) ? { port: parsed.port as number } : {}),
      ...(typeof parsed.bind === "string" && parsed.bind ? { bind: parsed.bind } : {}),
      ...(parsed.sessions === "hidden" || parsed.sessions === "visible" || parsed.sessions === "none"
        ? { sessions: parsed.sessions }
        : {}),
    };
  } catch (error) {
    console.error(`[pi-schedule-prompt] unreadable keeper config at ${file}:`, error);
    cached = { enabled: false };
  }
  cachedAt = stamp;
  return cached;
};

/**
 * Whether unbound jobs belong to the keeper.
 *
 * Without a keeper (plain `pi`, no `keeper.json`) they keep upstream's rule and
 * fire in whatever session is open. With one, the extension must not arm them
 * as well, or every job would run twice.
 */
export const keeperOwnsUnboundJobs = (): boolean => keeperConfig().enabled;
