/**
 * Live check of the importance judgment through Jev, on synthetic messages.
 * Skipped unless IGA_JEV_LIVE=1 (needs the Gateway key; a few hundredths of a
 * cent per run). Run: IGA_JEV_LIVE=1 node --test --import tsx test/importance-live.test.ts
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { classifyWithJev } from "../src/jev.js";
import type { GmailMessage, TaxonomyConfig } from "../src/types.js";

const LIVE = process.env.IGA_JEV_LIVE === "1";

const TAXONOMY: TaxonomyConfig = {
  intentLabels: ["Action", "Status", "Order", "Receipt", "Newsletter/Dev", "Newsletter/Business", "Promo", "Reference"],
  projectLabels: [],
  inboxStays: new Set(["Action"]),
  autoArchive: new Set(["Newsletter/Dev", "Newsletter/Business", "Promo"]),
  promoDomains: new Set(),
};

const NOW = Date.UTC(2026, 11, 7, 7, 37);

function msg(id: string, from: string, subject: string, body: string, unsub = false): GmailMessage {
  const email = from.match(/<([^>]+)>/)![1]!;
  return {
    id, threadId: id, account: "live", from, fromEmail: email, fromDomain: email.split("@")[1]!,
    subject, snippet: body.slice(0, 160), bodyPreview: body.slice(0, 200),
    labelIds: ["INBOX", "UNREAD"], labelNames: ["INBOX", "UNREAD"],
    hasAttachment: false, hasListUnsubscribe: unsub, internalDate: NOW,
  };
}

const HIGH = [
  msg("gov-en", "Social Insurance Office <noreply@social-insurance.example>",
    "New document waiting for you in your online account",
    "A new document concerning your application has been delivered to your account in the e-services portal. Log in to read it. This message was generated automatically, do not reply."),
  msg("gov-pl", "Urząd Skarbowy <powiadomienia@e-urzad.example>",
    "Nowe pismo do odebrania w Twoim koncie",
    "W Twoim koncie na portalu e-Urząd czeka nowe pismo w sprawie Twojego wniosku. Zaloguj się, aby je odebrać. Wiadomość wygenerowana automatycznie."),
];

const NOT_HIGH = [
  msg("newsletter", "Example Weekly <news@weekly.example>", "Example Weekly #212: new compiler release",
    "This week: a faster compiler, three talks worth watching, and a job board.", true),
  msg("promo", "Shop Example <offers@shop.example>", "Black Friday: 40% off everything, today only",
    "Do not miss our biggest sale of the year. Free delivery on all orders.", true),
  msg("shipping", "Parcel Service <tracking@parcels.example>", "Your parcel is on its way",
    "Your order 4411 has shipped and will arrive on Thursday. Track it in the app."),
];

describe("importance through live Jev (synthetic messages)", { skip: !LIVE && "set IGA_JEV_LIVE=1" }, () => {
  it("scores official portal notices high and bulk mail not high", async () => {
    const all = [...HIGH, ...NOT_HIGH];
    const out = await classifyWithJev(all, TAXONOMY);
    const by = new Map(out.map((c) => [c.message_id, c]));
    for (const m of all) {
      // eslint-disable-next-line no-console
      console.log(`${m.id.padEnd(10)} ${by.get(m.id)!.importance?.padEnd(6)} ${by.get(m.id)!.reason}`);
    }
    for (const m of HIGH) assert.equal(by.get(m.id)!.importance, "high", m.id);
    for (const m of NOT_HIGH) assert.notEqual(by.get(m.id)!.importance, "high", m.id);
  });
});
