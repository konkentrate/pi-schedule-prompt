/**
 * Everything the panel draws, as one plain JSON value.
 *
 * Pure with respect to the outside world except for the three reads it is
 * handed (job files, keeper state, run history), so the shape is testable and
 * the same value can be re-sent as `body.data` without reloading the page.
 */

import { readFileSync, existsSync } from "node:fs";

import { Cron } from "croner";

import type { CronJob } from "../types.js";
import { humanizeCron, displaySchedule } from "../scheduler.js";
import { keeperConfig, paths } from "./config.js";
import { projectLabel, type ProjectJobs } from "./jobs.js";
import { ownerInfo } from "./owner.js";
import type { RunRecord, RunStatus } from "./runs.js";

export interface KeeperState {
  enabled: boolean;
  up: boolean;
  pid?: number;
  startedAt?: string;
  heartbeatAgoMs?: number;
  jobs?: number;
  reason?: string;
}

export interface SnapJob {
  id: string;
  name: string;
  project: string;
  projectPath: string;
  projectMissing: boolean;
  schedule: string;
  human: string;
  type: CronJob["type"];
  enabled: boolean;
  nextRun?: string;
  nextRuns: string[];
  lastRun?: string;
  lastStatus?: string;
  runCount: number;
  model?: string;
  notify?: boolean;
  description?: string;
  prompt: string;
  mode: "chat" | "keeper";
  owner: "this" | "other" | "shared";
  ownerSession?: string;
  /** The opening line of the conversation that owns the job. */
  ownerTitle?: string;
  ownerLastActiveAt?: string;
  /** The owning conversation no longer exists on disk. */
  ownerMissing?: boolean;
  /** The job lives in the folder this chat is in (so it can be bound here). */
  inThisFolder: boolean;
  createdAt?: string;
  last?: {
    at: string;
    status: RunStatus;
    durationMs?: number;
    output?: string;
    error?: string;
  };
}

export interface Snapshot {
  at: string;
  tz: string;
  tzOffset: string;
  keeper: KeeperState;
  counts: {
    total: number;
    enabled: number;
    failing: number;
    chat: number;
    keeper: number;
    dueSoon: number;
  };
  projects: Array<{ cwd: string; label: string; missing: boolean; count: number }>;
  jobs: SnapJob[];
  runs: RunRecord[];
}

const MAX_PROMPT = 1200;
const MAX_NEXT = 3;

/** The next few fire times, best effort — an invalid cron yields none. */
export const nextFireTimes = (job: CronJob, count = MAX_NEXT, from = new Date()): Date[] => {
  try {
    if (job.type === "cron") {
      // Upstream jobs are 6-field (with seconds); accept a 5-field one too.
      const fields = job.schedule.trim().split(/\s+/).length;
      const cron = new Cron(fields === 5 ? `0 ${job.schedule.trim()}` : job.schedule.trim());
      return cron.nextRuns(count, from).filter((date): date is Date => date instanceof Date);
    }
    if (job.type === "once") {
      const at = new Date(job.schedule);
      return Number.isNaN(at.getTime()) || at.getTime() <= from.getTime() ? [] : [at];
    }
    if (job.type === "interval" && job.intervalMs && job.intervalMs > 0) {
      const base = job.lastRun ? new Date(job.lastRun) : from;
      const start = Number.isNaN(base.getTime()) ? from : base;
      const out: Date[] = [];
      let next = new Date(start.getTime() + job.intervalMs);
      while (next.getTime() <= from.getTime()) next = new Date(next.getTime() + job.intervalMs);
      for (let index = 0; index < count; index += 1) {
        out.push(new Date(next.getTime() + index * job.intervalMs));
      }
      return out;
    }
  } catch {
    // Croner throws on invalid patterns; the row simply shows no next run.
  }
  return [];
};

/** Extra cron shapes PiChamber's panel spells out; falls back to humanizeCron. */
const extendedCron = (expression: string): string | undefined => {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 6) return undefined;
  const [second, minute, hour, dom, month, dow] = parts;
  const time = (h: string, m: string): string =>
    `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
  const everyDays = /^\*\/(\d+)$/.exec(dom);
  if (second === "0" && everyDays && month === "*" && dow === "*") {
    return `every ${everyDays[1]} days at ${time(hour, minute)}`;
  }
  const everyMonths = /^\*\/(\d+)$/.exec(month);
  if (second === "0" && dom === "1" && everyMonths) {
    return `every ${everyMonths[1]} months at ${time(hour, minute)}`;
  }
  if (second === "0" && dom === "*" && month === "*" && /^[0-6](,[0-6])*$/.test(dow)) {
    const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    return `${dow.split(",").map((day) => names[Number(day)] ?? day).join(", ")} at ${time(hour, minute)}`;
  }
  return undefined;
};

const humanSchedule = (job: CronJob): string => {
  if (job.type === "cron") return extendedCron(job.schedule) ?? humanizeCron(job.schedule);
  if (job.type === "interval" && job.intervalMs) {
    const minutes = Math.round(job.intervalMs / 60_000);
    return minutes >= 60 ? `every ${Math.round(minutes / 60)}h` : `every ${minutes} min`;
  }
  if (job.type === "idle") {
    const minutes = Math.round((job.intervalMs ?? 0) / 60_000);
    return `after ${minutes} min idle`;
  }
  return displaySchedule(job);
};

/** The keeper's own liveness file, or a reason why it is not up. */
export const readKeeperState = (): KeeperState => {
  const config = keeperConfig();
  if (!config.enabled) return { enabled: false, up: false, reason: "not configured" };
  const all = paths();
  let parsed: { pid?: number; startedAt?: string; heartbeatAt?: string; jobs?: number } | null = null;
  try {
    parsed = JSON.parse(readFileSync(all.stateFile, "utf-8"));
  } catch {
    return { enabled: true, up: false, reason: "never started" };
  }
  const pid = typeof parsed?.pid === "number" ? parsed.pid : undefined;
  const alive = pid ? isAlive(pid) : false;
  const heartbeatAt = parsed?.heartbeatAt ? new Date(parsed.heartbeatAt).getTime() : NaN;
  const heartbeatAgoMs = Number.isFinite(heartbeatAt) ? Date.now() - heartbeatAt : undefined;
  if (!alive) return { enabled: true, up: false, ...(pid ? { pid } : {}), reason: "not running" };
  if (heartbeatAgoMs !== undefined && heartbeatAgoMs > 75_000) {
    return { enabled: true, up: false, ...(pid ? { pid } : {}), heartbeatAgoMs, reason: "heartbeat stale" };
  }
  return {
    enabled: true,
    up: true,
    ...(pid ? { pid } : {}),
    ...(parsed?.startedAt ? { startedAt: parsed.startedAt } : {}),
    ...(heartbeatAgoMs !== undefined ? { heartbeatAgoMs } : {}),
    ...(typeof parsed?.jobs === "number" ? { jobs: parsed.jobs } : {}),
  };
};

export const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
};

/**
 * One record per run. A keeper run appends `running` when it starts and a
 * terminal record when it ends, with the same `(jobId, at)`; the later line
 * wins, so a finished run never shows up as still running.
 */
const oneRecordPerRun = (runs: RunRecord[]): RunRecord[] => {
  const byRun = new Map<string, RunRecord>();
  for (const run of runs) byRun.set(`${run.jobId}\u0000${run.at}`, run);
  return [...byRun.values()].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
};

export interface SnapshotInput {
  projects: ProjectJobs[];
  runs: RunRecord[];
  keeper: KeeperState;
  sessionId?: string;
  sessionCwd?: string;
  historyLimit?: number;
}

export const buildSnapshot = ({ projects, runs, keeper, sessionId, sessionCwd, historyLimit = 200 }: SnapshotInput): Snapshot => {
  const records = oneRecordPerRun(runs);
  const latest = new Map<string, RunRecord>();
  for (const run of records) latest.set(run.jobId, run);

  const jobs: SnapJob[] = [];
  for (const project of projects) {
    for (const job of project.jobs) {
      const fires = nextFireTimes(job);
      const owner: SnapJob["owner"] = !job.session ? "shared" : job.session === sessionId ? "this" : "other";
      const owner_ = owner === "other" ? ownerInfo(job.session) : undefined;
      const last = latest.get(job.id);
      jobs.push({
        id: job.id,
        name: job.name,
        project: projectLabel(project.cwd),
        projectPath: project.cwd,
        projectMissing: project.missing,
        schedule: job.schedule,
        human: humanSchedule(job),
        type: job.type,
        enabled: job.enabled,
        ...(fires[0] ? { nextRun: fires[0].toISOString() } : {}),
        nextRuns: fires.map((date) => date.toISOString()),
        ...(job.lastRun ? { lastRun: job.lastRun } : {}),
        ...(job.lastStatus ? { lastStatus: job.lastStatus } : {}),
        runCount: job.runCount ?? 0,
        ...(job.model ? { model: job.model } : {}),
        ...(job.notify !== undefined ? { notify: job.notify } : {}),
        ...(job.description ? { description: job.description } : {}),
        prompt: (job.prompt ?? "").slice(0, MAX_PROMPT),
        mode: job.session ? "chat" : "keeper",
        owner,
        ...(job.session ? { ownerSession: job.session } : {}),
        ...(owner_?.title ? { ownerTitle: owner_.title } : {}),
        ...(owner_?.lastActiveAt ? { ownerLastActiveAt: owner_.lastActiveAt } : {}),
        ...(owner_ ? { ownerMissing: owner_.missing } : {}),
        inThisFolder: Boolean(sessionCwd) && project.cwd === sessionCwd,
        ...(job.createdAt ? { createdAt: job.createdAt } : {}),
        ...(last
          ? {
              last: {
                at: last.at,
                status: last.status,
                ...(last.durationMs !== undefined ? { durationMs: last.durationMs } : {}),
                ...(last.output ? { output: last.output } : {}),
                ...(last.error ? { error: last.error } : {}),
              },
            }
          : {}),
      });
    }
  }

  jobs.sort((a, b) => {
    // Failures first, then enabled, then the soonest next fire, then name.
    const fail = Number(b.last?.status === "error" || b.lastStatus === "error") - Number(a.last?.status === "error" || a.lastStatus === "error");
    if (fail !== 0) return fail;
    const enabled = Number(b.enabled) - Number(a.enabled);
    if (enabled !== 0) return enabled;
    const an = a.nextRun ? new Date(a.nextRun).getTime() : Number.POSITIVE_INFINITY;
    const bn = b.nextRun ? new Date(b.nextRun).getTime() : Number.POSITIVE_INFINITY;
    if (an !== bn) return an - bn;
    return a.name.localeCompare(b.name);
  });

  const now = Date.now();
  const dueSoon = jobs.filter((job) => job.enabled && job.nextRun && new Date(job.nextRun).getTime() - now < 3_600_000).length;
  const failing = jobs.filter((job) => job.last?.status === "error" || job.last?.status === "killed" || job.lastStatus === "error").length;

  const projectRows = projects
    .map((project) => ({
      cwd: project.cwd,
      label: projectLabel(project.cwd),
      missing: project.missing,
      count: project.jobs.length,
    }))
    .filter((project) => project.count > 0);

  return {
    at: new Date().toISOString(),
    tz: "UTC",
    tzOffset: "+00:00",
    keeper,
    counts: {
      total: jobs.length,
      enabled: jobs.filter((job) => job.enabled).length,
      failing,
      chat: jobs.filter((job) => job.mode === "chat").length,
      keeper: jobs.filter((job) => job.mode === "keeper").length,
      dueSoon,
    },
    projects: projectRows,
    jobs,
    runs: records.slice(-historyLimit),
  };
};

/** A project folder that no longer exists is noise, not a failure. */
export const jobsInThisProject = (projects: ProjectJobs[], cwd: string | undefined): number =>
  cwd ? projects.find((project) => project.cwd === cwd)?.jobs.length ?? 0 : 0;

export const folderExists = (path: string): boolean => existsSync(path);
