/**
 * Watermark: a gap between runs never loses a message. Synthetic fixtures
 * (account `gap` in fixtures/unread.json, rules in fixtures/importance-rules),
 * a fake Jev helper, and a temp state file. No network.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
process.env.IGA_EMAIL_MOCK = "1";
process.env.IGA_RULES_DIR = path.join(here, "fixtures", "importance-rules");
process.env.IGA_JEV_HELPER = path.join(here, "fixtures", "fake_jev.py");
delete process.env.IGA_PROVIDER;

const { triage } = await import("../src/triage.js");
const { advance, selectNew } = await import("../src/watermark.js");
import type { GmailMessage } from "../src/types.js";

const DAY = 86_400_000;
const T0 = 1764925200000; // day 1 of the synthetic fixtures

function m(id: string, internalDate: number): GmailMessage {
  return {
    id, threadId: id, account: "a", from: "", fromEmail: "", fromDomain: "", subject: "", snippet: "",
    bodyPreview: "", labelIds: [], labelNames: [], hasAttachment: false, hasListUnsubscribe: false, internalDate,
  };
}

describe("watermark functions", () => {
  it("selects only messages newer than the watermark, keeping unseen ties", () => {
    const wm = { lastInternalDate: 100, lastIds: ["a"], updatedAt: "" };
    const picked = selectNew([m("a", 100), m("b", 100), m("c", 99), m("d", 101)], wm).map((x) => x.id);
    assert.deepEqual(picked, ["b", "d"]);
  });

  it("advances to the newest processed message and never backwards", () => {
    const first = advance(undefined, [m("a", 5), m("b", 9)])!;
    assert.equal(first.lastInternalDate, 9);
    assert.deepEqual(first.lastIds, ["b"]);
    assert.equal(advance(first, [m("old", 3)]), first);
  });
});

describe("triage across a two-day gap", () => {
  it("processes the message that arrived on the skipped day", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "iga-wm-"));
    const file = path.join(dir, "watermarks.json");
    // Last run saw only the day-1 message. Nothing ran on day 2.
    writeFileSync(file, JSON.stringify({ gap: { lastInternalDate: T0, lastIds: ["msg-gap-1"], updatedAt: "x" } }));

    const run = () => triage({
      accounts: ["gap"], maxResults: 100, dryRun: false, runHooks: false, batchSize: 10, mock: true,
      watermarkPath: file,
    });

    const report = await run();
    const ids = report.decisions.map((d) => d.message.id).sort();
    assert.deepEqual(ids, ["msg-gap-2", "msg-gap-3"], "day 2 and day 3, not day 1 again");
    assert.equal(report.watermarks[0]!.advanced, true);
    assert.deepEqual(report.warnings, []);

    const missed = report.decisions.find((d) => d.message.id === "msg-gap-2")!;
    assert.equal(missed.importance, "high");
    assert.equal(missed.archive, false);
    assert.deepEqual(report.important.map((i) => i.messageId), ["msg-gap-2"]);

    const saved = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(saved.gap.lastInternalDate, T0 + 2 * DAY);

    const again = await run();
    assert.equal(again.decisions.length, 0, "a second run has nothing new");
  });

  it("a dry run does not move the watermark", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "iga-wm-"));
    const file = path.join(dir, "watermarks.json");
    writeFileSync(file, JSON.stringify({ gap: { lastInternalDate: T0, lastIds: ["msg-gap-1"], updatedAt: "x" } }));
    const before = readFileSync(file, "utf8");
    const report = await triage({
      accounts: ["gap"], maxResults: 100, dryRun: true, runHooks: false, batchSize: 10, mock: true,
      watermarkPath: file,
    });
    assert.equal(report.decisions.length, 2);
    assert.equal(readFileSync(file, "utf8"), before);
  });

  it("reports the Jev fallback warning when the helper fails", async () => {
    process.env.FAKE_JEV_EXIT = "2";
    process.env.IGA_PROVIDER = "jev";
    const fakeClaude = path.join(mkdtempSync(path.join(tmpdir(), "iga-fc-")), "claude");
    writeFileSync(fakeClaude, "#!/bin/sh\necho '[]'\n", { mode: 0o755 });
    const savedPath = process.env.PATH;
    process.env.PATH = `${path.dirname(fakeClaude)}:${savedPath}`;
    try {
      const report = await triage({
        accounts: ["gap"], maxResults: 100, dryRun: true, runHooks: false, batchSize: 10, mock: true,
        watermarkPath: null,
      });
      assert.equal(report.warnings.length, 1);
      assert.match(report.warnings[0]!, /^⚠️ Jev unavailable \(no Gateway key/);
    } finally {
      delete process.env.FAKE_JEV_EXIT;
      delete process.env.IGA_PROVIDER;
      process.env.PATH = savedPath;
    }
  });
});
