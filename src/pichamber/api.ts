/**
 * Minimal local typing for the PiChamber extension API (`globalThis.pichamber`).
 *
 * PiChamber ships `pichamber.d.ts` inside `@pi-chamber/web`; we only use a
 * small part of it, and the extension must load under plain `pi` where the
 * global does not exist at all.
 */

export type PcAttention = "warning" | "error";

export type PcPanel =
  | {
      id: string;
      title?: string;
      icon?: string | null;
      badge?: string | null;
      count?: number | null;
      attention?: PcAttention | null;
      body?:
        | { blocks: PcBlock[] }
        | { html: string; data?: unknown }
        | { data: unknown }
        | null;
    }
  | { id: string; remove: true };

export type PcBlock = { component: string; props: Record<string, unknown> };

export interface PcToolDetails {
  view: { title?: string; meta?: string } & (
    | { blocks: PcBlock[] }
    | { html: string; data?: unknown }
  );
  open?: { panel: string; item?: string };
}

export interface Pichamber {
  readonly apiVersion: number;
  panel(ctx: unknown, panel: PcPanel): Promise<void>;
  card(ctx: unknown, card: unknown): Promise<void>;
}

/** The PiChamber API when this session runs under PiChamber, else undefined. */
export function pichamberApi(): Pichamber | undefined {
  const value = (globalThis as { pichamber?: Pichamber }).pichamber;
  return value && typeof value.panel === "function" ? value : undefined;
}

/** True inside a job run the keeper started (never spawn a keeper from there). */
export function isKeeperChild(): boolean {
  return process.env.SCHEDULER_CHILD === "1";
}
