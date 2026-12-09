/**
 * Triage orchestrator.
 *
 * Flow:
 *   1. Load taxonomy + accounts from rules/email/
 *   2. For each account: fetch inbox metadata for everything received since
 *      the account's watermark (the newest message already processed), read
 *      or unread, oldest first
 *   3. Pre-filter (deterministic rules, first-match-wins)
 *   4. Model classification: intent for everything pre-filter didn't catch,
 *      importance for every message (pre-filter hits included)
 *   5. Resolve label-name → label-id per account
 *   6. Apply labels via MCP (or dry-run print); high importance is never archived
 *   7. Advance the watermark (applied runs only)
 *   8. Optionally dispatch hooks
 *
 * `important` in the report lists every high-importance message with a
 * one-line action and due date, for the briefing to turn into tasks.
 */

import { loadConfig } from "./config-loader.js";
import { listUnread, listSince, batchApplyLabels } from "./gmail.js";
import { isLlmCandidate, preFilter, type PreFilterOptions } from "./pre-filter.js";
import { classifyBatched, type ClassifyOptions } from "./classifier.js";
import { resolveLabelNames } from "./label-resolver.js";
import { dispatchHooks } from "./hook-runner.js";
import {
  advance, defaultWatermarkPath, listFromMs, loadWatermarks, saveWatermarks, selectNew,
} from "./watermark.js";
import type { BatchModifyItem } from "./google/types.js";
import type {
  AccountAlias, AccountConfig, Classification, GmailMessage, TaxonomyConfig,
  TriageDecision, TriageOptions, HookRunResult,
} from "./types.js";

export interface TriageReport {
  accountsScanned: number;
  messagesScanned: number;
  preFilterHits: number;
  llmClassified: number;
  llmFallbacks: number;
  decisions: TriageDecision[];
  missingLabels: Array<{ account: AccountAlias; name: string }>;
  hookResults: HookRunResult[];
  dryRun: boolean;
  /** High-importance messages: never archived, to become tasks until handled. */
  important: ImportantItem[];
  /** Degraded steps, e.g. "⚠️ Jev unavailable (...)". Surface them as-is. */
  warnings: string[];
  /** Per account: where this run started and what is left for the next one. */
  watermarks: WatermarkReport[];
}

export interface ImportantItem {
  account: AccountAlias;
  messageId: string;
  threadId: string;
  from: string;
  subject: string;
  /** One line: what to do. */
  action: string;
  /** Deadline from the message, YYYY-MM-DD, else null. */
  due: string | null;
  receivedAt: string;
}

export interface WatermarkReport {
  account: AccountAlias;
  /** ISO time the run listed from (watermark, or the first-run lookback). */
  since: string;
  firstRun: boolean;
  processed: number;
  /** Messages after this run's batch, left for the next run. */
  remaining: number;
  /** Whether the watermark moved (applied runs only). */
  advanced: boolean;
}

/** Default page size when following the watermark: large enough for a missed day. */
export const WATERMARK_MAX_RESULTS = 100;

export type PreviewFn = (report: TriageReport) => void | Promise<void>;

export async function triage(opts: TriageOptions, preview?: PreviewFn): Promise<TriageReport> {
  const { taxonomy, accounts, senderRules, overrides } = await loadConfig();
  const preFilterOpts: PreFilterOptions = {
    senderRules,
    disabledDefaultRules: overrides.disabledDefaultRules,
  };

  const targetAccounts = opts.accounts.length
    ? accounts.filter((a) => opts.accounts.includes(a.alias))
    : accounts;

  if (targetAccounts.length === 0) {
    throw new Error(
      "No accounts to triage. Configure rules/email/accounts.md or pass --account <alias>.",
    );
  }

  const report: TriageReport = {
    accountsScanned: 0,
    messagesScanned: 0,
    preFilterHits: 0,
    llmClassified: 0,
    llmFallbacks: 0,
    decisions: [],
    missingLabels: [],
    hookResults: [],
    dryRun: opts.dryRun,
    important: [],
    warnings: [],
    watermarks: [],
  };
  const warn = (w: string) => { if (!report.warnings.includes(w)) report.warnings.push(w); };

  const useWatermark = opts.sinceWatermark !== false;
  const wmFile = opts.watermarkPath !== undefined
    ? opts.watermarkPath
    : (opts.mock && !process.env.IGA_EMAIL_WATERMARK_FILE ? null : defaultWatermarkPath());
  const watermarks = useWatermark ? await loadWatermarks(wmFile) : {};
  const processedByAccount = new Map<AccountAlias, GmailMessage[]>();

  for (const account of targetAccounts) {
    let messages: GmailMessage[];
    if (useWatermark) {
      const wm = watermarks[account.alias];
      // Mock runs without a state file look at every fixture.
      const from = wm || wmFile ? listFromMs(wm) : 0;
      const listed = await listSince(account.alias, account.email, from, opts.maxResults);
      messages = selectNew(listed.messages, wm);
      report.watermarks.push({
        account: account.alias,
        since: new Date(from).toISOString(),
        firstRun: !wm,
        processed: messages.length,
        remaining: listed.more,
        advanced: false,
      });
    } else {
      messages = await listUnread(account.alias, account.email, opts.maxResults);
    }
    processedByAccount.set(account.alias, messages);
    report.accountsScanned++;
    report.messagesScanned += messages.length;

    const decisions = await classifyAccount(messages, taxonomy, opts, preFilterOpts, warn);
    for (const d of decisions) {
      if (d.source === "pre-filter") report.preFilterHits++;
      else if (d.source === "llm") report.llmClassified++;
      else report.llmFallbacks++;
    }

    report.decisions.push(...decisions);
  }

  report.important = importantItems(report.decisions);

  if (preview) await preview(report);

  if (!opts.dryRun) {
    for (const account of targetAccounts) {
      const accountDecisions = report.decisions.filter(
        (d) => d.message.account === account.alias,
      );
      const missing = await applyDecisions(account, accountDecisions);
      for (const name of missing) {
        report.missingLabels.push({ account: account.alias, name });
      }
      if (useWatermark) {
        const next = advance(watermarks[account.alias], processedByAccount.get(account.alias) ?? []);
        if (next && next !== watermarks[account.alias]) {
          watermarks[account.alias] = next;
          const row = report.watermarks.find((w) => w.account === account.alias);
          if (row) row.advanced = true;
        }
      }
    }
    if (useWatermark) await saveWatermarks(wmFile, watermarks);
  }

  if (opts.runHooks) {
    report.hookResults = await dispatchHooks(report.decisions);
  }

  return report;
}

/** High-importance decisions as briefing items, oldest first. */
export function importantItems(decisions: TriageDecision[]): ImportantItem[] {
  return decisions
    .filter((d) => d.importance === "high")
    .sort((a, b) => a.message.internalDate - b.message.internalDate)
    .map((d) => ({
      account: d.message.account,
      messageId: d.message.id,
      threadId: d.message.threadId,
      from: d.message.from,
      subject: d.message.subject,
      action: d.action || `Read: ${d.message.subject}`,
      due: d.due ?? null,
      receivedAt: new Date(d.message.internalDate).toISOString(),
    }));
}

/** Copy the model's importance onto a decision. High importance is never archived. */
function withImportance(d: TriageDecision, c: Classification | undefined): TriageDecision {
  if (!c?.importance) return d;
  const out: TriageDecision = { ...d, importance: c.importance, action: c.action ?? null, due: c.due ?? null };
  if (c.importance === "high") out.archive = false;
  return out;
}

export async function classifyAccount(
  messages: GmailMessage[],
  taxonomy: TaxonomyConfig,
  opts: TriageOptions,
  preFilterOpts: PreFilterOptions,
  onWarning?: (w: string) => void,
  classifyOpts: Partial<ClassifyOptions> = {},
): Promise<TriageDecision[]> {
  const decisions: TriageDecision[] = [];
  const llmQueue: GmailMessage[] = [];
  const preFiltered: TriageDecision[] = [];

  for (const m of messages) {
    const hit = preFilter(m, taxonomy, preFilterOpts);
    if (hit) preFiltered.push(hit);
    else if (isLlmCandidate(m)) llmQueue.push(m);
    else {
      decisions.push({
        message: m,
        intent: "Reference",
        confidence: 0.2,
        reason: "No signal — fallback to Reference",
        source: "fallback",
        extras: [],
        archive: false,
      });
    }
  }

  // Importance is judged for every message, so pre-filter hits go to the
  // model too (importance only: their label is already decided).
  const needIntent = new Set(llmQueue.map((m) => m.id));
  const modelQueue = [...llmQueue, ...preFiltered.map((d) => d.message)];
  let byId = new Map<string, Classification>();
  if (modelQueue.length > 0) {
    const llmResults = await classifyBatched(modelQueue, taxonomy, {
      batchSize: opts.batchSize,
      ...(opts.model ? { model: opts.model } : {}),
      ...(opts.thinking ? { thinking: opts.thinking } : {}),
      needIntent: (m) => needIntent.has(m.id),
      ...(onWarning ? { onWarning } : {}),
      ...classifyOpts,
    });
    byId = new Map(llmResults.map((r) => [r.message_id, r] as const));
  }
  for (const d of preFiltered) decisions.push(withImportance(d, byId.get(d.message.id)));

  if (llmQueue.length > 0) {
    for (const m of llmQueue) {
      const result = byId.get(m.id);
      if (!result) {
        decisions.push({
          message: m,
          intent: "Reference",
          confidence: 0.1,
          reason: "LLM did not return classification — fallback to Reference",
          source: "fallback",
          extras: [],
          archive: false,
        });
        continue;
      }
      decisions.push(withImportance({
        message: m,
        intent: result.intent_label,
        project: result.project_label ?? null,
        confidence: result.confidence,
        reason: result.reason,
        source: "llm",
        extras: [],
        archive: taxonomy.autoArchive.has(result.intent_label),
      }, result));
    }
  }

  return decisions;
}

/**
 * Apply labels to Gmail. Returns label names that weren't found in the account.
 */
async function applyDecisions(
  account: AccountConfig,
  decisions: TriageDecision[],
): Promise<string[]> {
  const missingAll = new Set<string>();
  const items: BatchModifyItem[] = [];
  for (const d of decisions) {
    const labelNamesToAdd: string[] = [d.intent];
    if (d.project) labelNamesToAdd.push(d.project);
    for (const extra of d.extras) {
      if (extra === "star") labelNamesToAdd.push("STARRED");
      else labelNamesToAdd.push(extra);
    }

    const { ids: addIds, missing: addMissing } = await resolveLabelNames(
      account.alias, account.email, labelNamesToAdd,
    );
    addMissing.forEach((m) => missingAll.add(m));

    const removeIds: string[] = [];
    if (d.archive) {
      const { ids: removeResolved } = await resolveLabelNames(
        account.alias, account.email, ["INBOX"],
      );
      removeIds.push(...removeResolved);
    }

    if (addIds.length === 0 && removeIds.length === 0) continue;
    items.push({ messageId: d.message.id, addLabelIds: addIds, removeLabelIds: removeIds });
  }

  if (items.length > 0) {
    await batchApplyLabels(account.alias, account.email, items);
  }

  return [...missingAll];
}
