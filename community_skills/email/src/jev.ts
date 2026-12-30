/**
 * Jev backend for the email classifier: one structured call per message to
 * `typesafe-ai/jev` on the Vercel AI Gateway, through `engine/jev_call.py`
 * (which reads the key without printing it and logs every call in the
 * jev-ledger when that skill is installed).
 *
 * Jev answers only "choice" questions, so each message gets:
 *   intent      one of the taxonomy's intent labels
 *   project     one of the project labels, or none
 *   importance  high / normal / low (src/importance.ts)
 *   action      a verb from ACTION_VERBS, turned into a one-line action
 *   due         which of the dates written in the message is the deadline
 *
 * Any failure to reach Jev throws JevUnavailable; the caller falls back to
 * the Claude path and reports it.
 */

import { spawn } from "node:child_process";
import { dirname, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ACTION_INSTRUCTIONS, ACTION_VERBS, IMPORTANCE_CRITERIA, IMPORTANCE_INSTRUCTIONS,
  actionLine, dateCandidates, importanceFromProbabilities,
} from "./importance.js";
import type { Classification, GmailMessage, TaxonomyConfig } from "./types.js";

export class JevUnavailable extends Error {}

export interface JevAnswer {
  choice?: string;
  probabilities?: Record<string, number>;
}

export interface JevResponse {
  answers?: Record<string, JevAnswer>;
}

/** Sends one request body, returns the parsed response. Injected in tests. */
export type JevTransport = (body: JevRequest) => Promise<JevResponse>;

export interface JevRequest {
  state: Record<string, unknown>;
  questions: Record<string, unknown>;
}

const NO_PROJECT = "none";

/** Generic meanings for common labels when the taxonomy gives none. */
const DEFAULT_MEANINGS: Record<string, string> = {
  "Newsletter/Dev": "Developer or engineering newsletter",
  "Newsletter/Business": "Founder, SaaS or commerce newsletter",
  "Newsletter/Design": "Design newsletter",
  "Newsletter/News": "General or world news newsletter",
  Promo: "Marketing or promotional blast that is not a newsletter",
  Status: "Bot or system notification, automated report",
  Order: "Order or shipping update",
  Action: "The owner needs to do something",
  Wait: "The owner is waiting on someone",
  Family: "Family communication",
  Receipt: "Invoice, receipt or payment confirmation",
  Reference: "Something to keep for reference, nothing to do",
  Security: "Login alert, password change, security advisory",
};

export function intentCriteria(taxonomy: TaxonomyConfig): Record<string, string> {
  const out: Record<string, string> = {};
  for (const label of taxonomy.intentLabels) {
    out[label] = taxonomy.intentMeanings?.get(label) ?? DEFAULT_MEANINGS[label] ?? `Belongs under the "${label}" label`;
  }
  return out;
}

export function messageState(m: GmailMessage): Record<string, unknown> {
  return {
    email: {
      from: m.from,
      subject: (m.subject ?? "").slice(0, 300),
      snippet: (m.snippet ?? "").slice(0, 300),
      body_preview: (m.bodyPreview ?? "").slice(0, 300),
      has_attachment: m.hasAttachment,
      existing_labels: m.labelNames.filter((l) => !/^(INBOX|UNREAD|CATEGORY_|IMPORTANT|STARRED|SENT)/.test(l)),
      received: m.internalDate ? new Date(m.internalDate).toISOString().slice(0, 10) : undefined,
    },
  };
}

export function buildJevRequest(m: GmailMessage, taxonomy: TaxonomyConfig, needIntent = true): JevRequest {
  const questions: Record<string, unknown> = {
    importance: { type: "choice", instructions: IMPORTANCE_INSTRUCTIONS, criteria: IMPORTANCE_CRITERIA },
    action: {
      type: "choice",
      instructions: ACTION_INSTRUCTIONS,
      criteria: Object.fromEntries(Object.entries(ACTION_VERBS).map(([k, v]) => [k, v.criteria])),
    },
  };
  if (needIntent) {
    questions.intent = {
      type: "choice",
      instructions: "Which label fits `email` best?",
      criteria: intentCriteria(taxonomy),
    };
    if (taxonomy.projectLabels.length > 0) {
      const criteria: Record<string, string> = {};
      for (const p of taxonomy.projectLabels) criteria[p] = `About the "${p}" project or area`;
      criteria[NO_PROJECT] = "About none of these";
      questions.project = {
        type: "choice",
        instructions: "Which project or area of the owner's life is `email` about?",
        criteria,
      };
    }
  }
  const dates = dateCandidates(m);
  if (dates.length > 0) {
    const criteria: Record<string, string> = {};
    dates.forEach((d, i) => { criteria[`d${i}`] = `${d.iso} (written "${d.text}") is the date by which the owner must act`; });
    criteria.none = "None of these dates is a deadline for the owner";
    questions.due = {
      type: "choice",
      instructions: "Does `email` give the owner a deadline, and which of these dates is it?",
      criteria,
    };
  }
  return { state: messageState(m), questions };
}

function argmax(a: JevAnswer | undefined): string | undefined {
  if (!a) return undefined;
  if (a.choice) return a.choice;
  const entries = Object.entries(a.probabilities ?? {});
  if (entries.length === 0) return undefined;
  return entries.sort((x, y) => y[1] - x[1])[0]![0];
}

export function parseJevResponse(
  m: GmailMessage, taxonomy: TaxonomyConfig, resp: JevResponse, needIntent = true,
): Classification {
  const answers = resp.answers ?? {};
  const imp = answers.importance;
  if (!imp) throw new JevUnavailable("Jev response has no importance answer");
  const importance = importanceFromProbabilities(imp.probabilities, imp.choice);
  const verb = argmax(answers.action);
  const dueKey = argmax(answers.due);
  const dates = dateCandidates(m);
  const due = dueKey && dueKey !== "none" ? dates[Number(dueKey.slice(1))]?.iso ?? null : null;

  let intent = "Reference";
  let confidence = 0.5;
  let project: string | null = null;
  if (needIntent) {
    const ia = answers.intent;
    const picked = argmax(ia);
    if (!picked || !taxonomy.intentLabels.includes(picked)) {
      throw new JevUnavailable("Jev response has no valid intent answer");
    }
    intent = picked;
    confidence = Math.max(0, Math.min(1, Number(ia?.probabilities?.[picked] ?? 0.8)));
    const pr = argmax(answers.project);
    project = pr && pr !== NO_PROJECT && taxonomy.projectLabels.includes(pr) ? pr : null;
  }
  const pHigh = imp.probabilities?.high;
  return {
    message_id: m.id,
    intent_label: intent,
    project_label: project,
    confidence,
    reason: `Jev: ${needIntent ? `${intent}, ` : ""}importance ${importance}${pHigh !== undefined ? ` (p_high ${pHigh.toFixed(2)})` : ""}`,
    importance,
    action: importance === "low" ? "" : actionLine(verb, m.subject),
    due,
  };
}

/** Classify messages with Jev, a few at a time. Throws JevUnavailable on the first failure. */
export async function classifyWithJev(
  messages: GmailMessage[],
  taxonomy: TaxonomyConfig,
  opts: { transport?: JevTransport; concurrency?: number; needIntent?: (m: GmailMessage) => boolean } = {},
): Promise<Classification[]> {
  const transport = opts.transport ?? defaultTransport();
  const out: Classification[] = new Array(messages.length);
  let cursor = 0;
  let failure: unknown = null;
  const worker = async () => {
    while (failure === null) {
      const i = cursor++;
      if (i >= messages.length) return;
      const m = messages[i]!;
      const need = opts.needIntent ? opts.needIntent(m) : true;
      try {
        const resp = await transport(buildJevRequest(m, taxonomy, need));
        out[i] = parseJevResponse(m, taxonomy, resp, need);
      } catch (err) {
        failure = err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(opts.concurrency ?? 4, messages.length)) }, worker));
  if (failure !== null) {
    throw failure instanceof JevUnavailable ? failure : new JevUnavailable((failure as Error)?.message ?? String(failure));
  }
  return out;
}

/** engine/jev_call.py, next to src/ and dist/. */
export function jevHelperPath(): string {
  return process.env.IGA_JEV_HELPER ?? resolvePath(dirname(fileURLToPath(import.meta.url)), "..", "engine", "jev_call.py");
}

const EXIT_REASONS: Record<number, string> = { 2: "no Gateway key", 3: "spending cap reached", 4: "request failed" };

export function defaultTransport(timeoutMs = Number(process.env.IGA_JEV_TIMEOUT_MS ?? 30_000)): JevTransport {
  return (body) => new Promise<JevResponse>((resolve, reject) => {
    const proc = spawn(process.env.IGA_PYTHON ?? "python3", [jevHelperPath()], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, IGA_JEV_TIMEOUT: String(Math.ceil(timeoutMs / 1000)) },
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      reject(new JevUnavailable(`timed out after ${timeoutMs}ms`));
    }, timeoutMs + 3_000);
    proc.stdout.on("data", (d) => { stdout += d.toString(); });
    proc.stderr.on("data", (d) => { stderr += d.toString(); });
    proc.on("error", (err) => { clearTimeout(timer); reject(new JevUnavailable(err.message)); });
    proc.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const why = EXIT_REASONS[code ?? -1] ?? `exit ${code}`;
        reject(new JevUnavailable(`${why}: ${stderr.trim().split("\n").pop()?.slice(0, 200) ?? ""}`.replace(/: $/, "")));
        return;
      }
      try { resolve(JSON.parse(stdout) as JevResponse); } catch { reject(new JevUnavailable("unparseable response")); }
    });
    proc.stdin.write(JSON.stringify(body));
    proc.stdin.end();
  });
}
