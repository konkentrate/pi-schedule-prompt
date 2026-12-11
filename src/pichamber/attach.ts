/**
 * Wire the extension into PiChamber: one panel on the rail, one slash command,
 * one chat card for `schedule_prompt` calls, and run history.
 *
 * Everything here is optional from upstream's point of view: with no
 * `globalThis.pichamber` (plain `pi`) only `ensureKeeper()` does anything.
 *
 * State is keyed by the `pi` object, not by module globals: one daemon process
 * hosts several sessions and therefore several runtimes of this module, so a
 * module-level `disabled`/`ctx` would leak between them.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { CronJob } from "../types.js";
import { CronStorage } from "../storage.js";
import { appendRun, readRuns, type RunMode } from "./runs.js";
import { findJob, readAllProjects } from "./jobs.js";
import { buildSnapshot, readKeeperState, type Snapshot } from "./snapshot.js";
import { PANEL_HTML, PANEL_ID } from "./panel-html.js";
import { keeperConfig, paths } from "./config.js";
import { pichamberApi } from "./api.js";
import { ensureKeeper } from "./keeper-spawn.js";

interface AttachOptions {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  getScheduler: () => { runNow(id: string): void; updateJob(id: string, job: CronJob): void; removeJob(id: string): void } | undefined;
  getStorage: () => CronStorage | undefined;
}

/** An inline fire waiting for its turn to settle, so its run can be recorded. */
interface Pending {
  jobId: string;
  jobName: string;
  cwd: string;
  at: number;
  model?: string;
}

interface Runtime {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  sessionId?: string;
  cwd?: string;
  options: AttachOptions;
  bound: boolean;
  tick?: ReturnType<typeof setInterval>;
  debounce?: ReturnType<typeof setTimeout>;
  pending: Pending[];
  lastAssistantText: string;
}

const runtimes = new WeakMap<object, Runtime>();

const REFRESH_DEBOUNCE_MS = 150;
const TICK_MS = 30_000;

const sameCwd = (a: string | undefined, b: string | undefined): boolean => Boolean(a && b) && a === b;

/** "3m", "2d 15h" — the panel computes its own; this is for the badge only. */
const shortAgo = (iso: string | undefined): string => {
  if (!iso) return "";
  const ms = new Date(iso).getTime() - Date.now();
  if (!Number.isFinite(ms)) return "";
  const future = ms > 0;
  const seconds = Math.abs(ms) / 1000;
  const value = seconds < 90 ? `${Math.round(seconds)}s`
    : seconds < 5_400 ? `${Math.round(seconds / 60)}m`
      : seconds < 172_800 ? `${Math.round(seconds / 3_600)}h`
        : `${Math.round(seconds / 86_400)}d`;
  return future ? `in ${value}` : `${value} ago`;
};

const snapshotFor = (rt: Runtime): Snapshot => buildSnapshot({
  projects: readAllProjects(),
  runs: readRuns(keeperConfig().historyLimit ?? 200),
  keeper: readKeeperState(),
  sessionId: rt.sessionId,
  sessionCwd: rt.cwd,
});

const notify = (rt: Runtime, message: string, level: "info" | "warning" | "error" = "info"): void => {
  try {
    (rt.ctx.ui as { notify?: (text: string, level?: string) => void } | undefined)?.notify?.(message, level);
  } catch {
    // A notify is a courtesy; never let it break a command.
  }
};

/** Build the snapshot and push it to this session's panel (data-only). */
export const refreshFor = async (rt: Runtime): Promise<void> => {
  const api = pichamberApi();
  if (!api) return;
  let snapshot: Snapshot;
  try {
    snapshot = snapshotFor(rt);
  } catch (error) {
    console.error("[pi-schedule-prompt] could not build the schedules snapshot:", error);
    return;
  }
  const here = snapshot.jobs.filter((job) => job.projectPath === rt.cwd);
  const failingHere = here.some((job) => job.last?.status === "error" || job.last?.status === "killed");
  const upcoming = snapshot.jobs.find((job) => job.enabled && job.nextRun)?.nextRun;
  const badge = `${snapshot.counts.enabled} enabled${upcoming ? ` · next ${shortAgo(upcoming)}` : ""}`;
  try {
    await api.panel(rt.ctx, {
      id: PANEL_ID,
      title: "Schedules",
      icon: "alarm",
      badge: badge.slice(0, 24),
      attention: failingHere ? "error" : null,
      body: { html: PANEL_HTML, data: snapshot },
    });
  } catch (error) {
    console.error("[pi-schedule-prompt] could not update the schedules panel:", error);
  }
};

const scheduleRefresh = (rt: Runtime): void => {
  if (rt.debounce) clearTimeout(rt.debounce);
  rt.debounce = setTimeout(() => {
    rt.debounce = undefined;
    void refreshFor(rt);
  }, REFRESH_DEBOUNCE_MS);
  rt.debounce.unref?.();
};

// ---------------------------------------------------------------------------
// Run history
// ---------------------------------------------------------------------------

const textOf = (message: unknown): string => {
  const content = (message as { content?: unknown })?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part && typeof part === "object" && (part as { type?: string }).type === "text"
      ? String((part as { text?: unknown }).text ?? "")
      : ""))
    .join("")
    .trim();
};

const flushPending = (rt: Runtime, status: "success" | "error" | "killed", error?: string): void => {
  while (rt.pending.length) {
    const entry = rt.pending.shift();
    if (!entry) break;
    appendRun({
      at: new Date(entry.at).toISOString(),
      jobId: entry.jobId,
      jobName: entry.jobName,
      cwd: entry.cwd,
      mode: "chat",
      ...(entry.model ? { model: entry.model } : {}),
      status,
      durationMs: Date.now() - entry.at,
      ...(status === "success" && rt.lastAssistantText ? { output: rt.lastAssistantText } : {}),
      ...(error ? { error } : {}),
      ...(rt.sessionId ? { sessionId: rt.sessionId } : {}),
      source: "live",
    });
  }
  rt.lastAssistantText = "";
};

const onChange = (rt: Runtime, event: unknown): void => {
  scheduleRefresh(rt);
  const change = event as { type?: string; job?: CronJob; jobId?: string; error?: string };
  if (!change) return;
  if (change.type === "fire" && change.job) {
    // Subagent jobs post their own completion marker; inline ones are recorded
    // when the turn settles.
    if (!change.job.model) {
      rt.pending.push({
        jobId: change.job.id,
        jobName: change.job.name,
        cwd: rt.cwd ?? "",
        at: Date.now(),
      });
    }
    return;
  }
  if (change.type === "error" && change.jobId) {
    const found = findJob(change.jobId);
    appendRun({
      at: new Date().toISOString(),
      jobId: change.jobId,
      jobName: found?.job.name ?? change.jobId,
      cwd: found?.project.cwd ?? rt.cwd ?? "",
      mode: "chat",
      status: "error",
      error: change.error ?? "the scheduler reported an error",
      ...(rt.sessionId ? { sessionId: rt.sessionId } : {}),
      source: "live",
    });
  }
};

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

const setEnabled = async (rt: Runtime, id: string, enabled: boolean): Promise<void> => {
  const found = findJob(id);
  if (!found) return notify(rt, `No scheduled job with id ${id}.`, "warning");
  if (found.project.missing) return notify(rt, `The project folder for ${found.job.name} is gone.`, "error");
  const store = new CronStorage(found.project.cwd);
  store.updateJob(id, { enabled });
  const updated = store.getJob(id);
  const scheduler = sameCwd(rt.cwd, found.project.cwd) ? rt.options.getScheduler() : undefined;
  if (scheduler && updated) scheduler.updateJob(id, updated);
  notify(rt, `${found.job.name} ${enabled ? "enabled" : "disabled"}${scheduler ? "" : " (applies where it runs)"}.`);
  await refreshFor(rt);
};

const removeJob = async (rt: Runtime, id: string): Promise<void> => {
  const found = findJob(id);
  if (!found) return notify(rt, `No scheduled job with id ${id}.`, "warning");
  new CronStorage(found.project.cwd).removeJob(id);
  if (sameCwd(rt.cwd, found.project.cwd)) rt.options.getScheduler()?.removeJob(id);
  notify(rt, `Removed ${found.job.name}.`);
  await refreshFor(rt);
};

/** Ask the keeper to run one job once, in its own folder, with no chat. */
const askKeeper = async (rt: Runtime, id: string, name: string): Promise<void> => {
  try {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const dir = paths().requestsDir;
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${dir}/${id}.json`, JSON.stringify({ at: new Date().toISOString(), by: rt.sessionId }), "utf-8");
    notify(rt, `${name}: asked the keeper to run it now (headless, output in the run history).`);
  } catch (error) {
    notify(rt, `Could not ask the keeper: ${String(error)}`, "error");
  }
};

const runNow = async (rt: Runtime, id: string): Promise<void> => {
  const found = findJob(id);
  if (!found) return notify(rt, `No scheduled job with id ${id}.`, "warning");
  if (found.project.missing) return notify(rt, `${found.job.name}: its project folder is gone.`, "error");

  // Keeper jobs always run headless.
  if (!found.job.session) return askKeeper(rt, id, found.job.name);

  // A chat job bound to this chat: run it here, with this turn's context.
  if (sameCwd(rt.cwd, found.project.cwd) && found.job.session === rt.sessionId) {
    rt.options.getScheduler()?.runNow(id);
    return notify(rt, `${found.job.name}: running now.`);
  }

  // A chat job bound to some other conversation: do not make the user hunt for
  // it. Run it headless now; "Use this chat" permanently rebinds it.
  return askKeeper(rt, id, found.job.name);
};

/** Point a job at this chat, or at the keeper, without hunting for the owner. */
const rebind = async (rt: Runtime, id: string, to: "chat" | "keeper"): Promise<void> => {
  const found = findJob(id);
  if (!found) return notify(rt, `No scheduled job with id ${id}.`, "warning");
  if (to === "chat" && !sameCwd(rt.cwd, found.project.cwd)) {
    return notify(rt, `${found.job.name} lives in another folder; open a chat there to bind it.`, "warning");
  }
  const store = new CronStorage(found.project.cwd);
  if (to === "chat") {
    store.updateJob(id, { session: rt.sessionId });
  } else {
    // `undefined` drops the key on save, which is what "no session" means.
    store.updateJob(id, { session: undefined });
  }
  const updated = store.getJob(id);
  if (sameCwd(rt.cwd, found.project.cwd) && updated) rt.options.getScheduler()?.updateJob(id, updated);
  notify(rt, to === "chat"
    ? `${found.job.name} now runs in this chat.`
    : `${found.job.name} now runs on the keeper (no chat needed).`);
  await refreshFor(rt);
};

const summary = (rt: Runtime): string => {
  const snapshot = snapshotFor(rt);
  if (!snapshot.jobs.length) return "No scheduled jobs.";
  const soonest = snapshot.jobs.find((job) => job.enabled && job.nextRun);
  return [
    `${snapshot.counts.total} jobs (${snapshot.counts.enabled} enabled, ${snapshot.counts.chat} chat, ${snapshot.counts.keeper} keeper)`,
    snapshot.keeper.up ? "keeper up" : `keeper ${snapshot.keeper.reason ?? "down"}`,
    soonest ? `next: ${soonest.name} ${shortAgo(soonest.nextRun)}` : "",
  ].filter(Boolean).join(" · ");
};

const registerCommand = (rt: Runtime): void => {
  rt.pi.registerCommand("sched", {
    description: "Scheduled prompts: list, enable/disable, remove, run now, bind/keeper",
    handler: async (args: string) => {
      const [verb, id] = String(args ?? "").trim().split(/\s+/);
      switch (verb) {
        case "":
        case "list":
          return notify(rt, summary(rt));
        case "refresh":
          await refreshFor(rt);
          return notify(rt, "Schedules refreshed.");
        case "enable":
          return id ? setEnabled(rt, id, true) : notify(rt, "usage: /sched enable <jobId>", "warning");
        case "disable":
          return id ? setEnabled(rt, id, false) : notify(rt, "usage: /sched disable <jobId>", "warning");
        case "remove":
          return id ? removeJob(rt, id) : notify(rt, "usage: /sched remove <jobId>", "warning");
        case "run":
          return id ? runNow(rt, id) : notify(rt, "usage: /sched run <jobId>", "warning");
        case "bind":
          return id ? rebind(rt, id, "chat") : notify(rt, "usage: /sched bind <jobId>", "warning");
        case "keeper":
          return id ? rebind(rt, id, "keeper") : notify(rt, "usage: /sched keeper <jobId>", "warning");
        default:
          return notify(rt, `Unknown: ${verb}. Try list, refresh, enable, disable, remove, run, bind, keeper.`, "warning");
      }
    },
  });
};

// ---------------------------------------------------------------------------
// Chat card for `schedule_prompt` calls
// ---------------------------------------------------------------------------

const jobItems = (snapshot: Snapshot): Array<Record<string, unknown>> => snapshot.jobs.slice(0, 8).map((job, index) => {
  const state = job.last?.status === "error" || job.last?.status === "killed"
    ? "failed" as const
    : job.last?.status === "running"
      ? "working" as const
      : job.enabled ? "done" as const : "stopped" as const;
  const provider = job.model?.includes("/") ? job.model.split("/")[0] : undefined;
  return {
    id: `job-${index + 1}`,
    title: job.name,
    description: job.human,
    meta: job.nextRun ? shortAgo(job.nextRun) : job.enabled ? "" : "paused",
    status: { state },
    ...(provider ? { icon: { provider } } : {}),
  };
});

const registerToolResult = (rt: Runtime): void => {
  rt.pi.on("tool_result", async (event) => {
    if (!pichamberApi() || event.toolName !== "schedule_prompt") return;
    let snapshot: Snapshot;
    try {
      snapshot = snapshotFor(rt);
    } catch {
      return;
    }
    const blocks = snapshot.jobs.length
      ? [{ component: "items", props: { items: jobItems(snapshot) } }]
      : [{ component: "markdown", props: { body: "No scheduled jobs." } }];
    return {
      details: {
        ...(event.details && typeof event.details === "object" ? event.details : {}),
        pichamber: {
          view: {
            title: "Scheduled jobs",
            meta: `${snapshot.counts.enabled} enabled`,
            blocks,
          },
          open: { panel: PANEL_ID },
        },
      },
    };
  });
};

/** The live runtime for a `pi` instance (several may exist in one process). */
export const runtimeFor = (pi: object): Runtime | undefined => runtimes.get(pi);

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------

/** Called from the extension's `session_start`, after the scheduler starts. */
export const setupPichamber = async (incoming: AttachOptions): Promise<void> => {
  const { pi, ctx } = incoming;
  const sessionId = (() => {
    try {
      return ctx.sessionManager?.getSessionId?.() as string | undefined;
    } catch {
      return undefined;
    }
  })();

  const previous = runtimes.get(pi);
  if (previous?.tick) clearInterval(previous.tick);
  if (previous?.debounce) clearTimeout(previous.debounce);

  const rt: Runtime = {
    pi,
    ctx,
    sessionId,
    cwd: ctx.cwd,
    options: incoming,
    bound: previous?.bound ?? false,
    pending: previous?.pending ?? [],
    lastAssistantText: previous?.lastAssistantText ?? "",
  };
  runtimes.set(pi, rt);

  // The keeper is not PiChamber-specific: any session in this agent dir keeps
  // it alive (and a keeper's own child runs never spawn another).
  try {
    ensureKeeper();
  } catch (error) {
    console.error("[pi-schedule-prompt] keeper not started:", error);
  }

  if (!pichamberApi()) return;

  if (!rt.bound) {
    rt.bound = true;

    // `cron:change` is the upstream scheduler's own event; the bus is per
    // session, so this only hears this runtime's fires.
    (pi as unknown as { events?: { on?: (name: string, handler: (event: unknown) => void) => void } })
      .events?.on?.("cron:change", (event: unknown) => {
        const current = runtimes.get(pi);
        if (current) onChange(current, event);
      });

    pi.on("message_end", async (event) => {
      const current = runtimes.get(pi);
      if (!current) return;
      const message = (event as { message?: unknown }).message as
        | { role?: string; customType?: string; details?: Record<string, unknown>; content?: unknown }
        | undefined;
      if (!message) return;
      if (message.customType === "scheduled_prompt" && typeof message.details?.mode === "string") {
        const mode = message.details.mode;
        if (mode === "subagent_done" || mode === "subagent_error") {
          appendRun({
            at: new Date().toISOString(),
            jobId: String(message.details.jobId ?? "unknown"),
            jobName: String(message.details.jobName ?? "unknown"),
            cwd: current.cwd ?? "",
            mode: "chat" as RunMode,
            ...(typeof message.details.model === "string" ? { model: message.details.model } : {}),
            status: mode === "subagent_done" ? "success" : "error",
            ...(typeof message.details.output === "string" ? { output: message.details.output } : {}),
            ...(typeof message.details.error === "string" ? { error: message.details.error } : {}),
            ...(current.sessionId ? { sessionId: current.sessionId } : {}),
            source: "live",
          });
          scheduleRefresh(current);
        }
        return;
      }
      if (message.role === "assistant" && current.pending.length) {
        const text = textOf(message);
        if (text) current.lastAssistantText = text;
      }
    });

    pi.on("agent_settled", async (event) => {
      const current = runtimes.get(pi);
      if (!current || !current.pending.length) return;
      const aborted = Boolean((event as { aborted?: boolean }).aborted);
      flushPending(current, aborted ? "killed" : "success");
      scheduleRefresh(current);
    });

    registerCommand(rt);
    registerToolResult(rt);

    pi.on("session_shutdown", async () => {
      const current = runtimes.get(pi);
      if (!current) return;
      if (current.tick) clearInterval(current.tick);
      current.tick = undefined;
      if (current.debounce) clearTimeout(current.debounce);
      current.debounce = undefined;
    });
  }

  rt.tick = setInterval(() => void refreshFor(rt), TICK_MS);
  rt.tick.unref?.();

  await refreshFor(rt);
};
