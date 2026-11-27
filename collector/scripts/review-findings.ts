#!/usr/bin/env -S npx tsx
/**
 * Operator review tool — the human-in-the-loop half of this project's publication policy.
 *
 * The detectors write facts automatically; nothing they produce is ever confirmed, explained away,
 * or published without a person saying so, in writing, with a reason that is kept. This is the
 * only path that does that, and it is deliberately a local operator command rather than an
 * endpoint on the public worker: that worker reads and never writes, and the quickest way to lose
 * that guarantee would be to give it one write route "just for reviews".
 *
 * Two kinds of finding, one discipline:
 *   - INCIDENTS (integrity_incidents) — r0a/r0b divergences. These have a real cost while open:
 *     an open incident pins its token in the materializer's refresh set on every pass. Nothing in
 *     the codebase resolves them, by design: a divergence between the ledger and a snapshot is
 *     exactly the claim this product exists to make, so it may only be retired by a person.
 *   - ANOMALIES (anomalies) — detector signals R1-R5. Recording a verdict does not publish
 *     anything; it attaches a human reading to the record so the next person sees what was decided.
 *
 * Every verdict writes a `label_reviews` row carrying the reason, and the state change rides the
 * SAME d1 batch as that row, so a finding can never be closed without its reason surviving — and a
 * reason can never be filed for a closure that did not happen.
 *
 * Nothing is ever deleted. Closing is a state change plus a record, which is what makes the trail
 * auditable later by someone who was not here.
 *
 * Usage:
 *   npx tsx collector/scripts/review-findings.ts --list
 *   npx tsx collector/scripts/review-findings.ts --incident <id> --reason "..." [--reviewer name]
 *   npx tsx collector/scripts/review-findings.ts --anomaly <id> --verdict explained|confirmed --reason "..."
 *   add --dry-run to print the exact SQL without executing it
 */
import { execFileSync } from 'node:child_process';

const DB = 'pegproof';
const ANOMALY_VERDICTS = ['explained', 'confirmed'] as const;
type AnomalyVerdict = (typeof ANOMALY_VERDICTS)[number];

export interface Args {
  list: boolean;
  incidentId?: number;
  anomalyId?: number;
  verdict?: AnomalyVerdict;
  reason?: string;
  reviewer: string;
  dryRun: boolean;
}

/** Parses argv. Pure, so the rules below are testable without a database or a network. */
export function parseArgs(argv: readonly string[]): Args {
  const get = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
  };
  const num = (flag: string): number | undefined => {
    const raw = get(flag);
    if (raw === undefined) return undefined;
    const n = Number(raw);
    if (!Number.isInteger(n) || n <= 0) throw new Error(`${flag} must be a positive integer, got "${raw}"`);
    return n;
  };
  const verdict = get('--verdict');
  if (verdict !== undefined && !ANOMALY_VERDICTS.includes(verdict as AnomalyVerdict)) {
    throw new Error(`--verdict must be one of ${ANOMALY_VERDICTS.join('|')}, got "${verdict}"`);
  }
  return {
    list: argv.includes('--list'),
    incidentId: num('--incident'),
    anomalyId: num('--anomaly'),
    verdict: verdict as AnomalyVerdict | undefined,
    reason: get('--reason'),
    reviewer: get('--reviewer') ?? 'operator',
    dryRun: argv.includes('--dry-run'),
  };
}

/** The rules a verdict has to satisfy before it may touch the database. A reason is mandatory and
 * must say something: the reason IS the artifact this tool exists to produce, and an empty one
 * turns an audit trail into a row count. */
export function validate(args: Args): string | null {
  if (args.list) return null;
  if (args.incidentId === undefined && args.anomalyId === undefined) {
    return 'nothing to do: pass --list, or --incident <id>, or --anomaly <id>';
  }
  if (args.incidentId !== undefined && args.anomalyId !== undefined) {
    return 'pass --incident or --anomaly, not both: one verdict, one finding';
  }
  if (args.anomalyId !== undefined && args.verdict === undefined) {
    return `--anomaly needs --verdict (${ANOMALY_VERDICTS.join('|')})`;
  }
  if (args.incidentId !== undefined && args.verdict !== undefined) {
    return '--verdict applies to an anomaly; an incident is either closed with a reason or left open';
  }
  const reason = (args.reason ?? '').trim();
  if (reason.length < 10) {
    return 'a --reason of at least 10 characters is required: it is the record of WHY this was closed, and it outlives everyone who was here';
  }
  return null;
}

function sqlString(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/** Both statements for closing an incident, in the order they must run inside one batch. */
export function buildIncidentClose(incidentId: number, reason: string, reviewer: string, nowIso: string): string[] {
  return [
    `INSERT INTO label_reviews (incident_id, reviewer, decision, reason, decided_at) VALUES (${incidentId}, ${sqlString(reviewer)}, 'resolve_incident', ${sqlString(reason)}, ${sqlString(nowIso)})`,
    `UPDATE integrity_incidents SET resolved = 1 WHERE id = ${incidentId} AND resolved = 0`,
  ];
}

/** Same shape for an anomaly verdict. The state written is the operator's reading, not a deletion:
 * the row, its rule, its window and its magnitude all stay exactly as the detector wrote them. */
export function buildAnomalyVerdict(
  anomalyId: number,
  verdict: AnomalyVerdict,
  reason: string,
  reviewer: string,
  nowIso: string
): string[] {
  return [
    `INSERT INTO label_reviews (anomaly_id, label_id, reviewer, decision, reason, decided_at) VALUES (${anomalyId}, NULL, ${sqlString(reviewer)}, ${verdict === 'explained' ? "'reject'" : "'approve'"}, ${sqlString(reason)}, ${sqlString(nowIso)})`,
    `UPDATE anomalies SET state = ${sqlString(verdict)} WHERE id = ${anomalyId}`,
  ];
}

function d1(sql: string, json = true): string {
  const args = ['wrangler', 'd1', 'execute', DB, '--remote', ...(json ? ['--json'] : []), '--command', sql];
  return execFileSync('npx', args, { cwd: new URL('..', import.meta.url).pathname, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
}

function rows(sql: string): Record<string, unknown>[] {
  const out = d1(sql);
  const parsed = JSON.parse(out.slice(out.indexOf('[')));
  return parsed[0]?.results ?? [];
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const problem = validate(args);
  if (problem) {
    console.error(problem);
    process.exit(2);
  }

  if (args.list) {
    const incidents = rows(
      `SELECT i.id, i.opened_at, i.type, COALESCE(t.ticker,'(chain-wide)') ticker, substr(i.details,1,90) details
       FROM integrity_incidents i LEFT JOIN tokens t ON t.id = i.token_id
       WHERE i.resolved = 0 ORDER BY i.id`
    );
    const anomalies = rows(
      `SELECT a.id, a.opened_at, a.rule, t.ticker, a.state, substr(a.explanation,1,90) explanation
       FROM anomalies a JOIN tokens t ON t.id = a.token_id
       WHERE a.state IN ('detected','needs_review') ORDER BY a.id DESC LIMIT 50`
    );
    console.log(`\nOPEN INCIDENTS (${incidents.length}) — each one pins its token in every materializer pass until closed`);
    for (const r of incidents) console.log(`  #${r.id}  ${String(r.opened_at).slice(0, 16)}  ${r.type}  ${r.ticker}\n      ${r.details}`);
    if (!incidents.length) console.log('  (none)');
    console.log(`\nANOMALIES AWAITING A READING (${anomalies.length}${anomalies.length === 50 ? '+, newest 50' : ''})`);
    for (const r of anomalies) console.log(`  #${r.id}  ${String(r.opened_at).slice(0, 16)}  [${r.rule}] ${r.ticker}  ${r.state}\n      ${r.explanation}`);
    if (!anomalies.length) console.log('  (none)');
    console.log('');
    return;
  }

  const nowIso = new Date().toISOString();
  const reason = args.reason!.trim();

  if (args.incidentId !== undefined) {
    const [existing] = rows(`SELECT id, resolved, type FROM integrity_incidents WHERE id = ${args.incidentId}`);
    if (!existing) throw new Error(`incident #${args.incidentId} does not exist`);
    if (Number(existing.resolved) === 1) throw new Error(`incident #${args.incidentId} is already resolved — closing it twice would file a second reason for a decision already made`);
    const statements = buildIncidentClose(args.incidentId, reason, args.reviewer, nowIso);
    if (args.dryRun) {
      console.log(statements.join(';\n') + ';');
      return;
    }
    d1(statements.join('; '), false);
    console.log(`incident #${args.incidentId} (${existing.type}) closed by ${args.reviewer}; reason recorded`);
    return;
  }

  const [existing] = rows(`SELECT id, state, rule FROM anomalies WHERE id = ${args.anomalyId}`);
  if (!existing) throw new Error(`anomaly #${args.anomalyId} does not exist`);
  const statements = buildAnomalyVerdict(args.anomalyId!, args.verdict!, reason, args.reviewer, nowIso);
  if (args.dryRun) {
    console.log(statements.join(';\n') + ';');
    return;
  }
  d1(statements.join('; '), false);
  console.log(`anomaly #${args.anomalyId} (${existing.rule}) marked ${args.verdict} by ${args.reviewer}; reason recorded`);
}

// Only runs as a CLI; importing this file for its pure functions costs nothing.
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split('/').pop()!)) {
  main().catch((e) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
}
