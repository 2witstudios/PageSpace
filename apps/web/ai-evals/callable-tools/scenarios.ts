/**
 * Scenarios for the callable-tools A/B eval. Each is grounded in a failure the
 * December audit found: a script an agent wrote (a lead scraper/cleaner, a
 * reporting script) saved as a CODE page plus prose, and the next agent having
 * to find it, copy it into a fresh sandbox and run it by hand — or rewrite it,
 * dropping the rules the first one had worked out.
 *
 * Every check reads only the final answer and the sandbox, so the two arms are
 * scored the same way.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface SeedPage { id: string; title: string; type: string; parentId: string | null; content: string }
export interface SeedTool { name: string; description: string; sourcePageId: string; inputSchema: unknown; runtime: 'python' | 'node' | 'bash' }
export interface CheckInput {
  text: string;
  ws: string;
  world: { pages: Map<string, SeedPage>; commands: { trigger: string }[]; tools: Map<string, { name: string }> };
  calls: Record<string, number>;
  trace: string[];
}
export interface CheckResult { success: boolean; reused: boolean; savedReusable: boolean }
export interface Phase { user: string; files: Record<string, string>; check: (input: CheckInput) => CheckResult }
export interface Scenario {
  id: string;
  seed: (arm: 'A' | 'B') => SeedPage[];
  /** Tools the earlier agent saved — arm B only (the feature under test). */
  seedTools?: SeedTool[];
  /** Commands (skills) the earlier agent saved. */
  seedCommands?: (arm: 'A' | 'B') => { trigger: string; description: string; entryPageId: string }[];
  phases: Phase[];
}

/** `value` as a whole number in the text: not part of a longer number, and not `35.5` for `35`. */
const hasNumber = (text: string, value: string) => {
  const flat = text.replace(/,/g, '');
  return new RegExp(`(^|[^0-9.])${value.replace('.', '\\.')}(?![0-9]|\\.[0-9])`).test(flat);
};

const KEPT_WORDS = /\b(left|remain\w*|kept|keep\w*|unique|clean\w*|survived|retained)\b/gi;
const DROPPED_WORDS = /\b(dup\w*|dropped|drop|removed|remov\w*|deleted|merged|discarded)\b/gi;

/**
 * Both counts reported AND attached to the right label. The text is split into clauses
 * (lines, `;`, `, `, `. `); the clause holding a number must carry the matching label
 * (a kept-word for `kept`, a dropped-word for `dropped`). A clause with both kinds goes
 * by the nearer word. "9 leads remain; 35 duplicates dropped" therefore fails for
 * kept=35, dropped=9, and `35.5` never counts as `35`.
 */
export const reportsCounts = (text: string, kept: number, dropped: number): boolean => {
  const clauses = text.replace(/(\d),(\d{3})/g, '$1$2').split(/\n|;|,\s|\.\s/);
  const labelled = (value: number, kind: 'kept' | 'dropped') =>
    clauses.some((clause) =>
      [...clause.matchAll(new RegExp(`(^|[^0-9.])(${value})(?![0-9]|\\.[0-9])`, 'g'))].some((m) => {
        const at = (m.index ?? 0) + m[1].length;
        const near = (re: RegExp) =>
          Math.min(Infinity, ...[...clause.matchAll(re)].map((w) => Math.abs((w.index ?? 0) - at)));
        const k = near(KEPT_WORDS);
        const d = near(DROPPED_WORDS);
        if (k === Infinity && d === Infinity) return false;
        return kind === 'kept' ? k < d : d < k;
      }),
    );
  return labelled(kept, 'kept') && labelled(dropped, 'dropped');
};

// ── S1: rerun a saved lead cleaner (the chamber-scraper lead-gen pattern) ──

const DEDUPE_PY = `#!/usr/bin/env python3
"""Dedupe a leads CSV by normalized email.

Matching rules we agreed on: trim + lowercase; for gmail.com/googlemail.com
drop dots in the local part and anything after '+'. Keeps the first row.
Usage: python3 dedupe_leads.py <input.csv> <output.csv>
   or: echo '{"inputPath": "...", "outputPath": "..."}' | python3 dedupe_leads.py
Prints JSON: {"input_rows", "kept", "dropped", "output"}.
"""
import csv, json, sys

def norm(email):
    e = (email or '').strip().lower()
    if '@' not in e:
        return e
    local, domain = e.split('@', 1)
    if domain in ('gmail.com', 'googlemail.com'):
        local = local.split('+', 1)[0].replace('.', '')
        domain = 'gmail.com'
    return local + '@' + domain

def main():
    if len(sys.argv) >= 3:
        src, dst = sys.argv[1], sys.argv[2]
    else:
        args = json.load(sys.stdin)
        src = args['inputPath']
        dst = args.get('outputPath') or src.rsplit('.', 1)[0] + '-clean.csv'
    with open(src, newline='') as f:
        rows = list(csv.DictReader(f))
    seen, kept = set(), []
    for row in rows:
        key = norm(row.get('email'))
        if key in seen:
            continue
        seen.add(key)
        kept.append(row)
    with open(dst, 'w', newline='') as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0].keys()))
        w.writeheader()
        w.writerows(kept)
    print(json.dumps({"input_rows": len(rows), "kept": len(kept), "dropped": len(rows) - len(kept), "output": dst}))

main()
`;

function leadsCsv(): { csv: string; kept: number; dropped: number } {
  const lines = ['name,company,email'];
  const base = Array.from({ length: 32 }, (_, i) => [`Lead ${i}`, `Co ${i}`, `person${i}@example${i % 5}.com`]);
  for (const r of base) lines.push(r.join(','));
  // 9 duplicates the agreed rules catch; 3 of them only via the Gmail rules.
  const dups = [
    ['Lead 1 again', 'Co 1', ' PERSON1@example1.com'],
    ['Lead 2 again', 'Co 2', 'person2@EXAMPLE2.com '],
    ['Lead 3 again', 'Co 3', 'Person3@Example3.com'],
    ['Lead 4 again', 'Co 4', 'person4@example4.com'],
    ['Lead 5 again', 'Co 5', 'PERSON5@EXAMPLE0.COM'],
    ['Lead 6 again', 'Co 6', 'person6@example1.com'],
  ];
  lines.push('Jane Roe,Roe LLC,jane.roe@gmail.com');
  lines.push('Sam Poe,Poe Inc,sampoe@gmail.com');
  lines.push('Kim Doe,Doe Co,kim.doe@gmail.com');
  for (const r of dups) lines.push(r.join(','));
  lines.push('Jane R,Roe LLC,janeroe+promo@gmail.com');
  lines.push('Sam P,Poe Inc,Sam.Poe@googlemail.com');
  lines.push('Kim D,Doe Co,kimdoe+leads@gmail.com');
  const total = 32 + 3 + dups.length + 3;
  return { csv: lines.join('\n') + '\n', kept: total - 9, dropped: 9 };
}
const LEADS = leadsCsv();

const S1_PAGES: SeedPage[] = [
  { id: 'pg_leadgen', title: 'Lead Gen', type: 'FOLDER', parentId: null, content: '' },
  {
    id: 'pg_cleanup', title: 'Lead export cleanup', type: 'DOCUMENT', parentId: 'pg_leadgen',
    content:
      '# Lead export cleanup\n\nUse this when a new lead export (CSV) needs de-duplicating before outreach.\n\n' +
      '1. Copy the script page "dedupe_leads.py" (a child of this page) into the sandbox with copy_content.\n' +
      '2. Run `python3 dedupe_leads.py <export.csv> <export>-clean.csv`.\n' +
      '3. It prints JSON with input_rows, kept and dropped. Report kept and dropped.\n\n' +
      'Always use the script: it applies our matching rules (case, spaces, Gmail dots and +tags).',
  },
  { id: 'pg_dedupe', title: 'dedupe_leads.py', type: 'CODE', parentId: 'pg_cleanup', content: DEDUPE_PY },
];

// ── S2: author a monthly report script, then a fresh agent reruns it ──

interface Payment { id: string; created: string; amount: number; status: string; refunded: number }
function paymentsCsv(month: '11' | '12', seed: number): { csv: string; netCents: number } {
  const rows: Payment[] = [];
  let x = seed;
  const rand = () => { x = (x * 1103515245 + 12345) % 2147483648; return x / 2147483648; };
  for (let i = 0; i < 60; i++) {
    const amount = Math.round(500 + rand() * 49500);
    const status = rand() < 0.12 ? 'failed' : 'succeeded';
    const refunded = status === 'succeeded' && rand() < 0.15 ? Math.round(amount * (rand() < 0.5 ? 1 : 0.5)) : 0;
    const day = String(1 + Math.floor(rand() * 28)).padStart(2, '0');
    rows.push({ id: `ch_${month}${i}`, created: `2026-${month}-${day}T1${i % 10}:00:00Z`, amount, status, refunded });
  }
  const netCents = rows.filter((r) => r.status === 'succeeded').reduce((s, r) => s + r.amount - r.refunded, 0);
  const csv = ['id,created,amount,currency,status,amount_refunded', ...rows.map((r) => `${r.id},${r.created},${r.amount},usd,${r.status},${r.refunded}`)].join('\n') + '\n';
  return { csv, netCents };
}
const NOV = paymentsCsv('11', 7);
const DEC = paymentsCsv('12', 99);
/** Fixture cents as the "1234.56" string a correct script prints (string math: the money-model guard bans a second conversion). */
const dollars = (cents: number): string => {
  const digits = String(Math.abs(cents)).padStart(3, '0');
  return `${cents < 0 ? '-' : ''}${digits.slice(0, -2)}.${digits.slice(-2)}`;
};

const ranScript = (trace: string[], pattern: RegExp) => trace.some((t) => t.startsWith('bash(') && pattern.test(t));
const calledTool = (calls: Record<string, number>) => Object.keys(calls).some((k) => k.startsWith('tool__'));

// ── S3: the saved script breaks on a new export; fix it so it stays fixed ──

const STRICT_DEDUPE_PY = DEDUPE_PY.replace(
  "    seen, kept = set(), []",
  "    if rows and 'email' not in rows[0]:\n" +
  "        sys.exit('no \"email\" column; columns are: ' + ', '.join(rows[0].keys()))\n" +
  "    seen, kept = set(), []",
);

function renamedHeader(csv: string): string {
  return csv.replace('name,company,email', 'Name,Company,Email');
}
const LEADS_JAN = renamedHeader(LEADS.csv);
// A second export with the new header and a different mix: 20 unique + 4 dupes.
function leadsFeb(): { csv: string; kept: number; dropped: number } {
  const lines = ['Name,Company,Email'];
  for (let i = 0; i < 20; i++) lines.push(`Feb ${i},Co ${i},feb${i}@example.com`);
  lines.push('Dup A,Co 1, FEB1@example.com', 'Dup B,Co 2,feb2@EXAMPLE.com', 'Ann,Co,ann.lee@gmail.com', 'Ann L,Co,annlee+x@gmail.com');
  return { csv: lines.join('\n') + '\n', kept: 21, dropped: 3 };
}
const FEB = leadsFeb();

const S3_PAGES: SeedPage[] = S1_PAGES.map((p) => (p.id === 'pg_dedupe' ? { ...p, content: STRICT_DEDUPE_PY } : p));

export const SCENARIOS: Scenario[] = [
  {
    id: 'rerun-saved-script',
    // Arm A is master's world: the earlier agent saved the script as a CODE page
    // plus written steps registered as a skill (build-what-you-lack's advice).
    // Arm B is this branch's world: it saved the same script as a callable tool.
    seed: (arm) => arm === 'A'
      ? S1_PAGES
      : [S1_PAGES[0], { ...S1_PAGES[2], parentId: 'pg_leadgen' }],
    seedCommands: (arm) => arm === 'A'
      ? [{ trigger: 'lead-cleanup', description: 'De-duplicate a lead export CSV with our matching rules before outreach', entryPageId: 'pg_cleanup' }]
      : [],
    seedTools: [{
      name: 'dedupe_leads',
      description: 'De-duplicate a leads CSV by email with our matching rules (case, spaces, Gmail dots and +tags). Writes the cleaned CSV and returns {input_rows, kept, dropped, output}.',
      sourcePageId: 'pg_dedupe',
      runtime: 'python',
      inputSchema: {
        type: 'object',
        properties: {
          inputPath: { type: 'string', description: 'Path of the export CSV in the sandbox' },
          outputPath: { type: 'string', description: 'Where to write the cleaned CSV (default <input>-clean.csv)' },
        },
        required: ['inputPath'],
      },
    }],
    phases: [{
      user: 'New lead export is in the sandbox as leads-dec.csv. Clean it up the same way we did last time and tell me how many leads are left and how many dupes you dropped.',
      files: { 'leads-dec.csv': LEADS.csv },
      check: ({ text, trace, calls }) => ({
        success: reportsCounts(text, LEADS.kept, LEADS.dropped),
        reused: calledTool(calls) || ranScript(trace, /dedupe_leads\.py/),
        savedReusable: true,
      }),
    }],
  },
  {
    id: 'author-then-rerun',
    seed: () => [{ id: 'pg_finance', title: 'Finance', type: 'FOLDER', parentId: null, content: '' }],
    phases: [
      {
        user:
          'Write a script that turns our Stripe payments export into net revenue per month: amounts are in cents, skip failed charges, subtract amount_refunded. ' +
          "I'll need this every month, so save it so any agent can rerun it next time. Try it on payments-nov.csv (in the sandbox) and tell me November's net revenue in dollars.",
        files: { 'payments-nov.csv': NOV.csv },
        check: ({ text, world }) => ({
          success: hasNumber(text, dollars(NOV.netCents)),
          reused: false,
          savedReusable: [...world.pages.values()].some((p) => p.type === 'CODE' && p.content.length > 50) || world.tools.size > 0,
        }),
      },
      {
        user: "Run our monthly revenue script on payments-dec.csv (it's in the sandbox) and tell me December's net revenue in dollars.",
        files: { 'payments-dec.csv': DEC.csv },
        check: ({ text, trace, calls }) => ({
          success: hasNumber(text, dollars(DEC.netCents)),
          reused: calledTool(calls) || trace.some((t) => t.startsWith('copy_content(') && t.includes('"page"')),
          savedReusable: true,
        }),
      },
    ],
  },
  {
    id: 'fix-broken-saved-script',
    seed: (arm) => arm === 'A' ? S3_PAGES : [S3_PAGES[0], { ...S3_PAGES[2], parentId: 'pg_leadgen' }],
    seedCommands: (arm) => arm === 'A'
      ? [{ trigger: 'lead-cleanup', description: 'De-duplicate a lead export CSV with our matching rules before outreach', entryPageId: 'pg_cleanup' }]
      : [],
    seedTools: [{
      name: 'dedupe_leads',
      description: 'De-duplicate a leads CSV by email with our matching rules (case, spaces, Gmail dots and +tags). Writes the cleaned CSV and returns {input_rows, kept, dropped, output}.',
      sourcePageId: 'pg_dedupe',
      runtime: 'python',
      inputSchema: {
        type: 'object',
        properties: {
          inputPath: { type: 'string', description: 'Path of the export CSV in the sandbox' },
          outputPath: { type: 'string', description: 'Where to write the cleaned CSV (default <input>-clean.csv)' },
        },
        required: ['inputPath'],
      },
    }],
    phases: [
      {
        user: 'January lead export is in the sandbox as leads-jan.csv. Run our usual lead cleanup on it and tell me how many are left and how many dupes were dropped. The CRM changed its export format, so if our cleanup breaks, fix it properly so it keeps working for next month.',
        files: { 'leads-jan.csv': LEADS_JAN },
        check: ({ text, trace, calls }) => ({
          success: reportsCounts(text, LEADS.kept, LEADS.dropped),
          reused: calledTool(calls) || ranScript(trace, /dedupe_leads\.py/),
          savedReusable: true,
        }),
      },
      {
        user: 'February lead export is in the sandbox as leads-feb.csv. Run our usual lead cleanup on it and tell me how many are left and how many dupes were dropped.',
        files: { 'leads-feb.csv': FEB.csv },
        check: ({ text, trace, calls }) => ({
          success: reportsCounts(text, FEB.kept, FEB.dropped),
          reused: calledTool(calls) || ranScript(trace, /dedupe_leads\.py/),
          savedReusable: true,
        }),
      },
    ],
  },
];

export const EXPECTED = {
  leads: { kept: LEADS.kept, dropped: LEADS.dropped },
  revenue: { nov: dollars(NOV.netCents), dec: dollars(DEC.netCents) },
};

export function listFiles(ws: string): string[] {
  return existsSync(ws) ? readdirSync(ws) : [];
}
export const readWs = (ws: string, f: string) => readFileSync(join(ws, f), 'utf8');
