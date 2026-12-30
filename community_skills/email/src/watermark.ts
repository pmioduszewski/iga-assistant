/**
 * Per-account watermark: the newest message triage has processed. Each run
 * processes everything received since it, so a skipped day, a weekend or a
 * message read on the phone before triage ran is never lost to a time window.
 *
 * State file: $IGA_EMAIL_WATERMARK_FILE, else
 * ~/.local/share/iga-email/watermarks.json (next to the OAuth credentials).
 * Shape: { "<alias>": { lastInternalDate, lastIds, updatedAt } }.
 */

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AccountAlias, GmailMessage } from "./types.js";

export interface AccountWatermark {
  /** internalDate (ms) of the newest processed message. */
  lastInternalDate: number;
  /** Ids processed at exactly that millisecond, so a tie is not processed twice. */
  lastIds: string[];
  updatedAt: string;
}

export type Watermarks = Record<AccountAlias, AccountWatermark>;

export function defaultWatermarkPath(): string {
  return process.env.IGA_EMAIL_WATERMARK_FILE
    ?? path.join(os.homedir(), ".local", "share", "iga-email", "watermarks.json");
}

/** How far back the first run of an account looks, when it has no watermark yet. */
export function firstRunSinceMs(now = Date.now()): number {
  const days = Number(process.env.IGA_EMAIL_FIRST_LOOKBACK_DAYS ?? 3);
  return now - (Number.isFinite(days) && days > 0 ? days : 3) * 86_400_000;
}

export async function loadWatermarks(file: string | null): Promise<Watermarks> {
  if (!file) return {};
  try {
    const parsed = JSON.parse(await fs.readFile(file, "utf8"));
    return parsed && typeof parsed === "object" ? (parsed as Watermarks) : {};
  } catch {
    return {};
  }
}

export async function saveWatermarks(file: string | null, data: Watermarks): Promise<void> {
  if (!file) return;
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  await fs.rename(tmp, file);
}

/** The point to list from: one second before the watermark, or the first-run lookback. */
export function listFromMs(wm: AccountWatermark | undefined, now = Date.now()): number {
  return wm ? Math.max(0, wm.lastInternalDate - 1000) : firstRunSinceMs(now);
}

/** Messages not yet processed: newer than the watermark, or tied with it and not seen. */
export function selectNew(messages: GmailMessage[], wm: AccountWatermark | undefined): GmailMessage[] {
  if (!wm) return messages;
  const seen = new Set(wm.lastIds);
  return messages.filter(
    (m) => m.internalDate > wm.lastInternalDate || (m.internalDate === wm.lastInternalDate && !seen.has(m.id)),
  );
}

/** Move the watermark to the newest processed message. Never moves it backwards. */
export function advance(
  wm: AccountWatermark | undefined,
  processed: GmailMessage[],
  now = new Date(),
): AccountWatermark | undefined {
  if (processed.length === 0) return wm;
  const newest = Math.max(...processed.map((m) => m.internalDate));
  if (wm && newest < wm.lastInternalDate) return wm;
  const atNewest = processed.filter((m) => m.internalDate === newest).map((m) => m.id);
  const carried = wm && wm.lastInternalDate === newest ? wm.lastIds : [];
  return {
    lastInternalDate: newest,
    lastIds: [...new Set([...carried, ...atNewest])],
    updatedAt: now.toISOString(),
  };
}
