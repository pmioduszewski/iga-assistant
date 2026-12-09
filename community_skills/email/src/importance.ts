/**
 * Importance: does a message need its owner, whoever sent it and whatever its
 * category. One generic definition shared by every classifier backend, so Jev
 * and the Claude fallback judge by the same words.
 *
 * Deliberately no sender, domain or office names here: importance comes from
 * what the message asks of the owner and what missing it would cost.
 */

import type { GmailMessage, Importance } from "./types.js";

export const IMPORTANCE_CRITERIA: Record<Importance, string> = {
  high:
    "The owner personally has to read, decide, pay, sign, reply to, book or collect something " +
    "(a document, decision, letter, request, bill or deadline waiting for them), and missing it " +
    "could cost money, legal standing, a deadline, a client or a family obligation. " +
    "Automated, no-reply or notification-style delivery does NOT lower this: a system notice " +
    "that a new document, decision or message is waiting in an online portal or account is high.",
  normal:
    "Worth knowing, or a small action that can wait days without a real consequence: routine " +
    "account notices, confirmations of something already done or paid, order and shipping " +
    "updates, ongoing low-stakes conversation. Also anything the owner set off themselves " +
    "moments ago and acts on at once if at all: one-time sign-in codes, magic sign-in or " +
    "verification links, alerts that confirm their own new login, device or key, reminders " +
    "or digests of their own tasks and calendar, access requests inside their own tools.",
  low:
    "Nothing to do and nothing lost if ignored: newsletters, marketing, promotions, sales, " +
    "digests, social network notifications, automated reports.",
};

export const IMPORTANCE_INSTRUCTIONS =
  "How much does `email` need its owner? Judge by what it asks of them and what happens if " +
  "they miss it, never by whether the sender is a person or an automated system.";

/** What the owner has to do. Keys are stable; labels start the one-line action. */
export const ACTION_VERBS: Record<string, { label: string; criteria: string }> = {
  read: { label: "Read", criteria: "Read or review something important, nothing else asked yet" },
  collect: {
    label: "Collect",
    criteria: "Open, download or pick up a document, letter, decision or parcel waiting for them",
  },
  pay: { label: "Pay", criteria: "Pay a bill, fee, tax, fine or invoice" },
  sign: { label: "Sign", criteria: "Sign, approve, confirm or accept something" },
  decide: { label: "Decide", criteria: "Make a decision or choose between options" },
  reply: { label: "Reply", criteria: "Answer the sender or send them something" },
  book: { label: "Book", criteria: "Book, schedule or attend an appointment, meeting or event" },
  none: { label: "", criteria: "Nothing to do" },
};

export const ACTION_INSTRUCTIONS = "What does `email` ask its owner to do?";

/** Build the one-line action from a verb key and the subject. Empty for "none". */
export function actionLine(verb: string | undefined, subject: string): string {
  const v = verb ? ACTION_VERBS[verb] : undefined;
  if (!v || !v.label) return "";
  const s = (subject || "").replace(/\s+/g, " ").trim();
  return s ? `${v.label}: ${s.slice(0, 140)}` : v.label;
}

/**
 * Map the importance answer to a level. A miss costs far more than a false
 * alarm, so "high" wins below a plain majority: when the model gives it at
 * least `highFloor`, the message is high.
 */
export function importanceFromProbabilities(
  probs: Partial<Record<string, number>> | undefined,
  choice: string | undefined,
  highFloor = 0.35,
): Importance {
  const p = (k: Importance) => Number(probs?.[k] ?? (choice === k ? 1 : 0));
  if (p("high") >= highFloor) return "high";
  if (choice === "low" || p("low") > p("normal")) return "low";
  return "normal";
}

export interface DateCandidate {
  iso: string;
  text: string;
}

const PATTERNS: Array<{ re: RegExp; parse: (m: RegExpMatchArray) => [number, number, number] | null }> = [
  // 2026-12-07
  { re: /\b(20\d{2})-(\d{1,2})-(\d{1,2})\b/g, parse: (m) => [+m[1]!, +m[2]!, +m[3]!] },
  // 07.12.2026, 07/12/2026, 7-12-2026
  { re: /\b(\d{1,2})[./-](\d{1,2})[./-](20\d{2})\b/g, parse: (m) => [+m[3]!, +m[2]!, +m[1]!] },
  // 07.12.26
  { re: /\b(\d{1,2})\.(\d{1,2})\.(\d{2})\b/g, parse: (m) => [2000 + +m[3]!, +m[2]!, +m[1]!] },
];

/**
 * Dates written in the message (numeric formats only), on or after the day it
 * arrived. A deadline is always ahead of the message, so earlier dates are
 * dropped. At most `limit`, in order of appearance, without repeats.
 */
export function dateCandidates(m: Pick<GmailMessage, "subject" | "snippet" | "bodyPreview" | "internalDate">, limit = 4): DateCandidate[] {
  const text = [m.subject, m.snippet, m.bodyPreview].filter(Boolean).join(" \n ");
  const received = m.internalDate ? new Date(m.internalDate) : null;
  const floor = received
    ? Date.UTC(received.getUTCFullYear(), received.getUTCMonth(), received.getUTCDate()) - 86_400_000
    : -Infinity;
  const found: Array<DateCandidate & { at: number }> = [];
  const seen = new Set<string>();
  for (const { re, parse } of PATTERNS) {
    for (const match of text.matchAll(re)) {
      const ymd = parse(match);
      if (!ymd) continue;
      const [y, mo, d] = ymd;
      if (mo < 1 || mo > 12 || d < 1 || d > 31) continue;
      const t = Date.UTC(y, mo - 1, d);
      const check = new Date(t);
      if (check.getUTCMonth() !== mo - 1) continue;
      if (t < floor) continue;
      const iso = `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
      if (seen.has(iso)) continue;
      seen.add(iso);
      found.push({ iso, text: match[0], at: match.index ?? 0 });
    }
  }
  return found.sort((a, b) => a.at - b.at).slice(0, limit).map(({ iso, text: t }) => ({ iso, text: t }));
}
