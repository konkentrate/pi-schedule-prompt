/**
 * Start the keeper process when this agent dir has one configured.
 *
 * The keeper is a plain detached process (bun runs `src/keeper.ts` as
 * TypeScript): it owns the clock for jobs that are not bound to a chat, so
 * they fire whether or not a Pi session is open. It is not a Pi session, so
 * the daemon's idle eviction cannot touch it.
 *
 * Kept deliberately dumb: no unit, no boot hook. Any session that starts while
 * the keeper is down brings it back; if it is already up (`pid` alive and
 * heartbeat fresh) this is one `readFileSync` and one `kill(pid, 0)`.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { keeperConfig, paths } from "./config.js";
import { isAlive, readKeeperState } from "./snapshot.js";
import { isKeeperChild } from "./api.js";

const here = fileURLToPath(new URL(".", import.meta.url));

/** `<package>/src/keeper.ts` */
const keeperEntry = (configured?: string): string => {
  if (configured && existsSync(configured)) return configured;
  return join(here, "..", "keeper.ts");
};

export const ensureKeeper = (): { started: boolean; reason?: string } => {
  if (isKeeperChild()) return { started: false, reason: "child run" };
  const config = keeperConfig();
  if (!config.enabled) return { started: false, reason: "not configured" };

  const all = paths();
  const state = readKeeperState();
  if (state.up && state.pid && isAlive(state.pid)) return { started: false, reason: "already running" };

  const entry = keeperEntry(config.entry);
  if (!existsSync(entry)) return { started: false, reason: `missing ${entry}` };

  try {
    const child = spawn(process.execPath, [entry], {
      cwd: all.root,
      detached: true,
      stdio: "ignore",
      env: {
        ...process.env,
        SCHEDULER_CHILD: "1",
        SCHEDULER_ENTRY: entry,
      },
    });
    child.unref();
    return { started: true };
  } catch (error) {
    console.error("[pi-schedule-prompt] could not spawn the keeper:", error);
    return { started: false, reason: String(error) };
  }
};
