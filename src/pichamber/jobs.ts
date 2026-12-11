/**
 * Read the job files of *every* project, not just this one.
 *
 * The upstream storage is per-cwd (`<agentDir>/schedule-prompts/projects/
 * <sha256(realpath(cwd))>.json`), which is exactly what makes a global view
 * cheap: read the folder, and each file carries its own `cwd`.
 *
 * Reads are cached by mtime, so a 30 s tick costs a few `stat` calls.
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { existsSync } from "node:fs";
import { join } from "node:path";

import type { CronJob, CronStore } from "../types.js";
import { paths } from "./config.js";

export interface ProjectJobs {
  key: string;
  file: string;
  cwd: string;
  /** The project folder is gone (a deleted checkout, /tmp scratch, …). */
  missing: boolean;
  mtimeMs: number;
  jobs: CronJob[];
}

interface Cached {
  mtimeMs: number;
  cwd: string;
  jobs: CronJob[];
}

const cache = new Map<string, Cached>();

const readStore = (file: string, mtimeMs: number, key: string): CronJob[] => {
  const hit = cache.get(file);
  if (hit && hit.mtimeMs === mtimeMs) return hit.jobs;
  let jobs: CronJob[] = [];
  let cwd = "";
  try {
    const parsed = JSON.parse(readFileSync(file, "utf-8")) as CronStore;
    if (Array.isArray(parsed.jobs)) {
      jobs = parsed.jobs.filter((job): job is CronJob => Boolean(job) && typeof job.id === "string");
    }
    cwd = typeof parsed.cwd === "string" ? parsed.cwd : "";
  } catch (error) {
    console.error(`[pi-schedule-prompt] unreadable job store ${file} (${key}):`, error);
  }
  cache.set(file, { mtimeMs, cwd, jobs });
  return jobs;
};

/** Every project store on disk, newest activity first. */
export const readAllProjects = (): ProjectJobs[] => {
  const dir = paths().projects;
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((name) => name.endsWith(".json"));
  } catch {
    return [];
  }
  const seen = new Set<string>();
  const projects: ProjectJobs[] = [];
  for (const name of names) {
    const file = join(dir, name);
    const key = name.replace(/\.json$/, "");
    let mtimeMs = 0;
    try {
      mtimeMs = statSync(file).mtimeMs;
    } catch {
      continue;
    }
    const jobs = readStore(file, mtimeMs, key);
    const cachedCwd = cache.get(file)?.cwd ?? "";
    const cwd = cachedCwd;
    seen.add(file);
    projects.push({ key, file, cwd, missing: !cwd || !existsSync(cwd), mtimeMs, jobs });
  }
  for (const file of cache.keys()) if (!seen.has(file)) cache.delete(file);
  return projects;
};

export interface FoundJob {
  job: CronJob;
  project: ProjectJobs;
}

/** One job by id, wherever it lives. */
export const findJob = (id: string): FoundJob | undefined => {
  for (const project of readAllProjects()) {
    const job = project.jobs.find((candidate) => candidate.id === id);
    if (job) return { job, project };
  }
  return undefined;
};

/** A job's project label: the folder name, or the path when it is odd. */
export const projectLabel = (cwd: string): string => {
  if (!cwd) return "(unknown project)";
  const trimmed = cwd.replace(/\/+$/, "");
  const parts = trimmed.split("/");
  return parts[parts.length - 1] || trimmed;
};
