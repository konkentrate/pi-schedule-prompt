/**
 * Run history: one JSON line per run, next to the job files.
 *
 * The jobs themselves only carry `lastRun` / `lastStatus` / `runCount`, so this
 * is the only place "what did it actually do" survives — including for jobs
 * that were later deleted.
 *
 * Appends are one `appendFileSync` of a complete line (atomic for small
 * writes); reads take the last N lines; the file is rotated when it passes
 * MAX_BYTES, keeping the most recent MAX_LINES.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { paths } from "./config.js";

export type RunStatus = "running" | "success" | "error" | "killed";
export type RunMode = "chat" | "keeper";

export interface RunRecord {
  at: string;
  jobId: string;
  jobName: string;
  cwd: string;
  mode: RunMode;
  model?: string;
  status: RunStatus;
  durationMs?: number;
  /** A short excerpt of the answer / error, never the whole transcript. */
  output?: string;
  error?: string;
  sessionId?: string;
  source?: "live" | "keeper" | "session";
  /** Basename of the full run log in `runs/`, when there is one. */
  log?: string;
}

const MAX_BYTES = 512 * 1024;
const MAX_LINES = 2000;

const file = (): string => paths().runsFile;

export const appendRun = (record: RunRecord): void => {
  try {
    const target = file();
    mkdirSync(dirname(target), { recursive: true });
    appendFileSync(target, `${JSON.stringify(trimRecord(record))}\n`, "utf-8");
    rotate();
  } catch (error) {
    console.error("[pi-schedule-prompt] could not write run history:", error);
  }
};

/** Keep a run record small enough that 200 of them fit in a panel. */
const trimRecord = (record: RunRecord): RunRecord => {
  const cut = (value: string | undefined, max: number): string | undefined => {
    if (typeof value !== "string") return undefined;
    const clean = value.replace(/\u0000/g, "").trim();
    return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
  };
  const output = cut(record.output, 600);
  const error = cut(record.error, 600);
  return {
    at: record.at,
    jobId: record.jobId,
    jobName: record.jobName,
    cwd: record.cwd,
    mode: record.mode,
    status: record.status,
    ...(record.model ? { model: record.model } : {}),
    ...(Number.isFinite(record.durationMs) ? { durationMs: record.durationMs as number } : {}),
    ...(output ? { output } : {}),
    ...(error ? { error } : {}),
    ...(record.sessionId ? { sessionId: record.sessionId } : {}),
    ...(record.source ? { source: record.source } : {}),
    ...(record.log ? { log: record.log } : {}),
  };
};

const rotate = (): void => {
  try {
    const target = file();
    if (statSync(target).size <= MAX_BYTES) return;
    const lines = readFileSync(target, "utf-8").split("\n").filter(Boolean);
    const kept = lines.slice(-MAX_LINES);
    writeFileSync(`${target}.tmp`, `${kept.join("\n")}\n`, "utf-8");
    renameSync(`${target}.tmp`, target);
  } catch {
    // Rotation is housekeeping; never fail a run because of it.
  }
};

/** The newest `limit` records, oldest first. */
export const readRuns = (limit = 200): RunRecord[] => {
  try {
    const target = file();
    if (!existsSync(target)) return [];
    const lines = readFileSync(target, "utf-8").split("\n");
    const records: RunRecord[] = [];
    for (let index = lines.length - 1; index >= 0 && records.length < limit; index -= 1) {
      const line = lines[index].trim();
      if (!line) continue;
      try {
        const parsed = JSON.parse(line) as RunRecord;
        if (parsed && typeof parsed.jobId === "string") records.push(parsed);
      } catch {
        // A torn last line (killed mid-write) is skipped, not fatal.
      }
    }
    return records.reverse();
  } catch {
    return [];
  }
};

/** Newest run per job id, for the list's status column. */
export const latestRunByJob = (runs: RunRecord[]): Map<string, RunRecord> => {
  const map = new Map<string, RunRecord>();
  for (const run of runs) map.set(run.jobId, run);
  return map;
};
