/**
 * Who owns a chat-bound job?
 *
 * A job with a `session` field fires only in that session, which is correct
 * but invisible: with hundreds of conversations you cannot tell which one a job
 * belongs to, or whether it still exists at all. Pi's session files are the
 * cheapest source of truth (`<agentDir>/sessions/<slug>/<iso>_<id>.jsonl`), so
 * we resolve the owner's file, the opening line of the conversation that
 * created the job, and when it was last active.
 *
 * Lookups are cached per session id: the panel rebuilds every 30 s and most
 * jobs point at the same one or two sessions.
 */

import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join } from "node:path";

import { getAgentDir } from "@earendil-works/pi-coding-agent";

export interface OwnerInfo {
  sessionId: string;
  missing: boolean;
  file?: string;
  /** The first thing said in that conversation, trimmed. */
  title?: string;
  lastActiveAt?: string;
}

const CACHE_MS = 5 * 60_000;
const MAX_SCAN_BYTES = 64 * 1024;
const cache = new Map<string, { at: number; info: OwnerInfo }>();

const sessionsDir = (): string => join(getAgentDir(), "sessions");

/** `<iso>_<sessionId>.jsonl` inside one project's session folder. */
const findFile = (sessionId: string): string | undefined => {
  let folders: string[] = [];
  try {
    folders = readdirSync(sessionsDir(), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return undefined;
  }
  const suffix = `_${sessionId}.jsonl`;
  for (const folder of folders) {
    const dir = join(sessionsDir(), folder);
    try {
      const name = readdirSync(dir).find((candidate) => candidate.endsWith(suffix));
      if (name) return join(dir, name);
    } catch {
      // an unreadable folder is not the owner
    }
  }
  return undefined;
};

/** The first user message in the file, from its first 64 KB. */
const openingLine = (file: string): string | undefined => {
  let bytes = "";
  try {
    const fd = openSync(file, "r");
    const buffer = Buffer.alloc(MAX_SCAN_BYTES);
    const read = readSync(fd, buffer, 0, MAX_SCAN_BYTES, 0);
    closeSync(fd);
    bytes = buffer.subarray(0, read).toString("utf-8");
  } catch {
    return undefined;
  }
  for (const line of bytes.split("\n")) {
    if (!line.trim()) continue;
    let entry: { message?: { role?: string; content?: unknown } };
    try {
      entry = JSON.parse(line);
    } catch {
      // A truncated last line: nothing after it matters here.
      continue;
    }
    if (entry.message?.role !== "user") continue;
    const content = entry.message.content;
    const text = typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
          .map((part) => (part && typeof part === "object" && (part as { type?: string }).type === "text"
            ? String((part as { text?: unknown }).text ?? "")
            : ""))
          .join(" ")
        : "";
    const clean = text.replace(/\s+/g, " ").trim();
    if (clean) return clean.length > 90 ? `${clean.slice(0, 89)}…` : clean;
  }
  return undefined;
};

export const ownerInfo = (sessionId: string | undefined): OwnerInfo | undefined => {
  if (!sessionId) return undefined;
  const hit = cache.get(sessionId);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.info;
  const file = findFile(sessionId);
  if (!file) {
    const info: OwnerInfo = { sessionId, missing: true };
    cache.set(sessionId, { at: Date.now(), info });
    return info;
  }
  const title = openingLine(file);
  let lastActiveAt: string | undefined;
  try {
    lastActiveAt = statSync(file).mtime.toISOString();
  } catch {
    // keep it absent
  }
  const info: OwnerInfo = {
    sessionId,
    missing: false,
    file,
    ...(title ? { title } : {}),
    ...(lastActiveAt ? { lastActiveAt } : {}),
  };
  cache.set(sessionId, { at: Date.now(), info });
  return info;
};
