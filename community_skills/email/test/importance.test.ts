/**
 * Importance gate: generic criteria, Jev request/response plumbing, the
 * never-archive rule for high importance, and the Claude fallback with its
 * warning line. All fixtures are synthetic; no network.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyBatched } from "../src/classifier.js";
import {
  IMPORTANCE_CRITERIA, actionLine, dateCandidates, importanceFromProbabilities,
} from "../src/importance.js";
import {
  buildJevRequest, classifyWithJev, JevUnavailable, parseJevResponse, type JevTransport,
} from "../src/jev.js";
import { classifyAccount, importantItems } from "../src/triage.js";
import type { GmailMessage, TaxonomyConfig, TriageOptions } from "../src/types.js";

const TAXONOMY: TaxonomyConfig = {
  intentLabels: ["Action", "Status", "Newsletter/Dev", "Promo", "Order", "Reference"],
  projectLabels: ["Acme"],
  inboxStays: new Set(["Action"]),
  autoArchive: new Set(["Status", "Newsletter/Dev", "Promo"]),
  promoDomains: new Set(),
  intentMeanings: new Map([["Status", "Bot or system notification"]]),
};

const DAY = 86_400_000;
const RECEIVED = Date.UTC(2026, 11, 7, 7, 37);

function msg(id: string, from: string, subject: string, snippet = "", extra: Partial<GmailMessage> = {}): GmailMessage {
  const email = (from.match(/<([^>]+)>/)?.[1] ?? from).toLowerCase();
  return {
    id, threadId: `t-${id}`, account: "test",
    from, fromEmail: email, fromDomain: email.split("@")[1] ?? "",
    subject, snippet, bodyPreview: snippet,
    labelIds: ["INBOX"], labelNames: ["INBOX"],
    hasAttachment: false, hasListUnsubscribe: false, internalDate: RECEIVED,
    ...extra,
  };
}

const PORTAL_NOTICE = msg(
  "gov", "Benefits Office <noreply@benefits-office.example>",
  "New document waiting in your portal account",
  "A decision on your application dated 05.12.2026 is ready. Collect it by 21.12.2026 in the e-services portal.",
);
const NEWSLETTER = msg("nl", "Example Weekly <news@weekly.example>", "Example Weekly #42", "This week in examples",
  { hasListUnsubscribe: true });

const OPTS: TriageOptions = { accounts: [], maxResults: 10, dryRun: true, runHooks: false, batchSize: 10, mock: true };

describe("importance criteria are generic", () => {
  it("say automated or no-reply delivery does not lower importance", () => {
    assert.match(IMPORTANCE_CRITERIA.high, /no-reply/i);
    assert.match(IMPORTANCE_CRITERIA.high, /portal/i);
  });

  it("name no sender, office or domain", () => {
    const all = Object.values(IMPORTANCE_CRITERIA).join(" ");
    assert.doesNotMatch(all, /@|\.(com|pl|gov|org|net)\b/i);
  });
});

describe("importanceFromProbabilities", () => {
  it("prefers high below a plain majority (a miss costs more than a false alarm)", () => {
    assert.equal(importanceFromProbabilities({ high: 0.4, normal: 0.5, low: 0.1 }, "normal"), "high");
  });
  it("keeps normal and low apart", () => {
    assert.equal(importanceFromProbabilities({ high: 0.05, normal: 0.7, low: 0.25 }, "normal"), "normal");
    assert.equal(importanceFromProbabilities({ high: 0.01, normal: 0.2, low: 0.79 }, "low"), "low");
  });
  it("works from a bare choice", () => {
    assert.equal(importanceFromProbabilities(undefined, "high"), "high");
  });
});

describe("dateCandidates and actionLine", () => {
  it("finds numeric dates on or after the day the message arrived", () => {
    const dates = dateCandidates(PORTAL_NOTICE);
    assert.deepEqual(dates.map((d) => d.iso), ["2026-12-21"]);
  });
  it("reads ISO and short years", () => {
    const m = msg("d", "a <a@a.example>", "Pay by 2026-12-30", "or 31.12.26", { internalDate: RECEIVED });
    assert.deepEqual(dateCandidates(m).map((d) => d.iso), ["2026-12-30", "2026-12-31"]);
  });
  it("builds a one-line action, empty for none", () => {
    assert.equal(actionLine("collect", "New document"), "Collect: New document");
    assert.equal(actionLine("none", "x"), "");
  });
});

describe("Jev request and response", () => {
  it("asks importance and action for every message, intent only when needed", () => {
    const full = buildJevRequest(PORTAL_NOTICE, TAXONOMY, true);
    assert.ok(full.questions.importance && full.questions.action && full.questions.intent && full.questions.project);
    assert.ok(full.questions.due, "a written date becomes a due question");
    const only = buildJevRequest(PORTAL_NOTICE, TAXONOMY, false);
    assert.equal(only.questions.intent, undefined);
    assert.equal(only.questions.project, undefined);
  });

  it("uses the taxonomy meaning as the label definition", () => {
    const q = buildJevRequest(NEWSLETTER, TAXONOMY).questions.intent as { criteria: Record<string, string> };
    assert.equal(q.criteria.Status, "Bot or system notification");
  });

  it("turns answers into a classification with action and due", () => {
    const c = parseJevResponse(PORTAL_NOTICE, TAXONOMY, {
      answers: {
        intent: { choice: "Status", probabilities: { Status: 0.6, Action: 0.4 } },
        project: { choice: "none" },
        importance: { choice: "high", probabilities: { high: 0.8, normal: 0.15, low: 0.05 } },
        action: { choice: "collect" },
        due: { choice: "d0" },
      },
    });
    assert.equal(c.importance, "high");
    assert.equal(c.intent_label, "Status");
    assert.equal(c.project_label, null);
    assert.equal(c.action, "Collect: New document waiting in your portal account");
    assert.equal(c.due, "2026-12-21");
  });

  it("rejects an answer without importance as unavailable", () => {
    assert.throws(() => parseJevResponse(NEWSLETTER, TAXONOMY, { answers: {} }), JevUnavailable);
  });

  it("classifyWithJev stops on the first failure", async () => {
    const transport: JevTransport = async () => { throw new Error("socket hang up"); };
    await assert.rejects(classifyWithJev([NEWSLETTER, PORTAL_NOTICE], TAXONOMY, { transport }), JevUnavailable);
  });
});

/** Transport that marks portal notices high, everything else low, and labels both Status. */
const fakeJev: JevTransport = async (body) => {
  const subject = String((body.state.email as { subject: string }).subject);
  const high = /portal/i.test(subject);
  return {
    answers: {
      ...(body.questions.intent ? { intent: { choice: "Status", probabilities: { Status: 0.7 } } } : {}),
      ...(body.questions.project ? { project: { choice: "none" } } : {}),
      importance: { choice: high ? "high" : "low", probabilities: { high: high ? 0.9 : 0.02 } },
      action: { choice: high ? "collect" : "none" },
      ...(body.questions.due ? { due: { choice: "d0" } } : {}),
    },
  };
};

describe("high importance in triage", () => {
  it("is never auto-archived, even when its label archives, and lands in `important`", async () => {
    const decisions = await classifyAccount([PORTAL_NOTICE, NEWSLETTER], TAXONOMY, OPTS, {}, undefined,
      { jevTransport: fakeJev });
    const gov = decisions.find((d) => d.message.id === "gov")!;
    const nl = decisions.find((d) => d.message.id === "nl")!;
    assert.equal(gov.intent, "Status");
    assert.equal(gov.importance, "high");
    assert.equal(gov.archive, false, "high importance overrides the Status auto-archive");
    assert.equal(nl.archive, true);
    const items = importantItems(decisions);
    assert.equal(items.length, 1);
    assert.equal(items[0]!.messageId, "gov");
    assert.equal(items[0]!.due, "2026-12-21");
    assert.match(items[0]!.action, /^Collect: /);
  });

  it("judges importance for pre-filter hits too (importance only, label kept)", async () => {
    const receipt = msg("inv", "Billing <noreply@billing.example>", "Invoice 12/2026 waiting in your portal account");
    const asked: string[] = [];
    const spy: JevTransport = async (body) => {
      asked.push(Object.keys(body.questions).sort().join(","));
      return fakeJev(body);
    };
    const decisions = await classifyAccount([receipt], TAXONOMY, OPTS, {}, undefined, { jevTransport: spy });
    assert.equal(decisions[0]!.source, "pre-filter");
    assert.equal(decisions[0]!.intent, "Receipt");
    assert.equal(decisions[0]!.importance, "high");
    assert.deepEqual(asked, ["action,importance"]);
  });
});

describe("Jev failure falls back to Claude with a warning", () => {
  it("prints the warning and classifies through the Claude path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "iga-email-test-"));
    const bin = join(dir, "fake-claude");
    // Reads the prompt, answers every message_id it finds.
    writeFileSync(bin, `#!/usr/bin/env node
let s = ""; process.stdin.on("data", (d) => s += d); process.stdin.on("end", () => {
  const ids = [...s.matchAll(/^message_id: (.+)$/gm)].map((m) => m[1]);
  process.stdout.write(JSON.stringify(ids.map((id) => ({ message_id: id, intent_label: "Action",
    project_label: null, confidence: 0.7, reason: "fake-claude", importance: "high", action: "Reply: x", due: null }))));
});
`);
    chmodSync(bin, 0o755);
    const saved = process.env.IGA_PROVIDER;
    delete process.env.IGA_PROVIDER;
    const warnings: string[] = [];
    try {
      const out = await classifyBatched([PORTAL_NOTICE], TAXONOMY, {
        batchSize: 10,
        claudeBin: bin,
        jevTransport: async () => { throw new JevUnavailable("no Gateway key"); },
        onWarning: (w) => warnings.push(w),
      });
      assert.equal(out.length, 1);
      assert.equal(out[0]!.reason, "fake-claude");
      assert.equal(out[0]!.importance, "high");
    } finally {
      if (saved === undefined) delete process.env.IGA_PROVIDER; else process.env.IGA_PROVIDER = saved;
    }
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /^⚠️ Jev unavailable \(no Gateway key\)/);
  });
});

describe("dates are relative to arrival", () => {
  it("drops dates before the message arrived", () => {
    const m = msg("old", "a <a@a.example>", "Meeting on 01.12.2026", "", { internalDate: RECEIVED + DAY });
    assert.deepEqual(dateCandidates(m), []);
  });
});
