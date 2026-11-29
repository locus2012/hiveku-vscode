#!/usr/bin/env node
/**
 * Guard: the scaffolded Claude Code permission allow-list must be (a) valid
 * glob syntax and (b) reads only.
 *
 * Two separate defects motivated this, both shipped for months:
 *
 *   1. Every rule was written REGEX-shaped — `mcp__hiveku__.*_get`. Claude Code
 *      permission rules are GLOBS: `*` is the only wildcard and `.` is literal,
 *      so those matched nothing. The block that exists to stop prompting on
 *      reads stopped none of it, silently. Two separate passes over this file
 *      each missed a subset, because a grep for `.*` right after the prefix
 *      does not catch `get_.*`.
 *
 *   2. Fixing the syntax naively opens a hole in the other direction. Glob `*`
 *      spans underscores, so `*_status` also matches `helpdesk_ticket_set_status`
 *      — a PATCH against a customer-facing ticket — which the list's own header
 *      promises is excluded.
 *
 *   3. Filtering only PATCH/PUT/DELETE left POST wide open — the exact hole
 *      knowledge.ts predicted in its own comment ("a POST leak through a glob
 *      would pass it silently"). Three live Microsoft Ads writes
 *      (ppc_bing_shared_negative_list_create / _items_add / _associate) rode
 *      in on '*_list_*' and were auto-approved for months while this gate
 *      printed "0 mutations". Most Hiveku reads are POST-dispatched, so POST
 *      cannot simply be banned: the rule is now "GET, or readOnlyHint, or
 *      named in POST_READS below", which forces a human decision on the next
 *      one instead of silence.
 *
 * So syntax alone is not enough: this expands every rule against the REAL tool
 * registry and fails if any tool that is not a declared read would be
 * auto-approved.
 *
 * Usage: node scripts/check-permission-rules.mjs   (exit 1 on any violation)
 */
import { readFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';

const SRC = new URL('../src/knowledge.ts', import.meta.url).pathname;
const REGISTRY = new URL(
  '../../hiveku-mcp-api-server/dist/tools/olympus-tools.js',
  import.meta.url,
).pathname;
// The Claude Code plugin's list of the reads that bill the account, when it is checked out beside this repo.
const PAID_READS_LIST = new URL(
  '../../hiveku-claude-plugin/data/vendor-tool-classification.json',
  import.meta.url,
).pathname;
const PENDING_TOOLS_MODULE = new URL(
  '../../hiveku-claude-plugin/test/pending-tools.mjs',
  import.meta.url,
);
// The plugin's tool index, generated from what the live server serves (gen-tool-index.mjs): it also carries the tools
// runtime modules register (Webflow live CMS writes, WordPress REST), which the Olympus registry build never lists.
const PLUGIN_TOOL_INDEX = new URL(
  '../../hiveku-claude-plugin/lib/tool-index.json',
  import.meta.url,
).pathname;

const src = readFileSync(SRC, 'utf8');

// ★ Scope the scrape to the ALLOW array. A bare file-wide match also swept up
// the mcp__hiveku__* names in the DENY list, counting rules that REMOVE a
// permission as rules that grant one — so denying a tool made this gate report
// one more approved tool, not one fewer.
const allowBlock = /const HIVEKU_ALLOW: string\[\] = \[([\s\S]*?)\n\];/.exec(src);
if (!allowBlock) {
  console.error('✖ could not find the HIVEKU_ALLOW array — did the allow-list move or get renamed?');
  process.exit(1);
}
const rules = [...allowBlock[1].matchAll(/'(mcp__hiveku__[^']+)'/g)].map((m) => m[1]);

// The ASK array (HIVEKU_ASK): the tools that start ad spend, forced to a prompt.
// Scoped out of the deny scrape below, or each one would be counted as a deny.
const askBlock = src.match(/const HIVEKU_ASK: string\[\] = \[([\s\S]*?)\n\];/);
if (!askBlock) {
  console.error('✖ could not find the HIVEKU_ASK array — did the ask-list move or get renamed?');
  process.exit(1);
}
const asked = new Set([...askBlock[1].matchAll(/'mcp__hiveku__([^']+)'/g)].map((m) => m[1]));

// Everything else in the file that names a Hiveku tool is a deny rule (the
// writeClaudeSettings deny loop). Deny beats allow and beats the permission
// mode, so a denied name is NOT auto-approved and must not be reported as such.
const denied = new Set(
  [...src.replace(allowBlock[0], '').replace(askBlock[0], '').matchAll(/'mcp__hiveku__([^']+)'/g)].map((m) => m[1]),
);

if (rules.length === 0) {
  console.error('✖ no mcp__hiveku__ permission rules found — did the allow-list move?');
  process.exit(1);
}

/**
 * POST-dispatched tools that really are reads.
 *
 * Hiveku routes many reads through POST (an `action:` body), so "method !== GET"
 * cannot mean "write" here. Each name below was checked against its route and
 * its registered description. Adding to this list is a decision to defend in
 * review — which is the entire point: the next POST that leaks through a glob
 * fails this gate instead of passing it silently.
 */
const POST_READS = new Set([
  // analytics probes — fetch a page / diagnose tracking, no writes
  'analytics_channel_scorecard', 'analytics_diagnose_tracking', 'analytics_probe_page',
  // builder inspection + dry runs
  'project_files_snapshot', 'project_files_status', 'project_checkpoint_restore_dry_run',
  'project_state_at', 'project_test_build', 'project_files_search', 'checkpoint_create',
  'verify_typecheck', 'verify_lint', 'verify_run_tests',
  'preview_http_get', 'preview_runtime_errors', 'preview_client_errors', 'preview_screenshot',
  // supabase inspection
  'supabase_auth_config_get', 'supabase_storage_list', 'supabase_edge_functions_list',
  'supabase_storage_objects_list', 'supabase_auth_users_list', 'supabase_auth_user_get',
  'supabase_table_rows_list', 'supabase_policies_list', 'supabase_migrations_list',
  // commerce + marketing reads
  'shopify_catalog_list', 'shopify_inventory_get',
  'ppc_experiments_list', 'marketing_offline_conversion_actions_list',
  'marketing_call_attribution_list', 'marketing_call_transcript_get',
  'email_campaign_metrics', 'content_page_views_get',
  // Hearing a narrator: a fixed sentence, nothing charged, and the route asks for read (voiceovers/preview).
  'brand_voice_sample_get',
]);

/**
 * Writes the allow-list approves ON PURPOSE, by exact name. Not reads, so they
 * do not belong in POST_READS.
 *
 * The agent feedback loop (2026-09-24): these file into Hiveku's own feedback
 * queue and nothing else - no customer data, no spend, nothing published - and
 * a prompt on every report would teach agents to stop reporting. Nothing that
 * touches a customer, spends money or changes the live site may join this list.
 */
const FEEDBACK_QUEUE_WRITES = new Set([
  'hiveku_report_issue', 'hiveku_request_feature', 'hiveku_feedback_followup',
]);

const problems = [];

/** A Claude Code permission glob as a regex: '*' is the only wildcard, anchored both ends. */
const toRe = (glob) =>
  new RegExp(
    '^' +
      glob
        .split('*')
        .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('.*') +
      '$',
  );

// ── (a) syntax ────────────────────────────────────────────────────────────
// A '.' is literal in a glob, so any '.' inside a rule is a regex leftover.
for (const rule of rules) {
  const tail = rule.replace('mcp__hiveku__', '');
  if (tail.includes('.')) {
    problems.push(`${rule} — regex syntax; globs use '*' only ('.' is a literal dot, so this matches nothing)`);
  }
}
// An ask rule is an exact tool name: a glob or a denied name there is a mistake
// (writeClaudeSettings skips a name its deny list covers, by name or glob, so
// that ask entry would silently gate nothing).
for (const name of asked) {
  if (/[.*]/.test(name)) problems.push(`mcp__hiveku__${name} — an ask rule names one tool exactly, no glob or regex`);
  const covering = [...denied].filter((d) => d === name || toRe(d).test(name));
  if (covering.length) {
    problems.push(
      `mcp__hiveku__${name} is in HIVEKU_ASK and covered by the deny list (${covering.map((d) => `mcp__hiveku__${d}`).join(', ')}) — pick one`,
    );
  }
}

// ── (b) reads that bill the account ───────────────────────────────────────
// The SEO data service registers these at run time, so the registry build below
// never lists them and the reads-only pass cannot see a glob approving one
// (HK-1155: '*_summary' approved six for months). The plugin's list names them:
// each must ask, or be denied, here too.
let paidReads = [];
if (!existsSync(PAID_READS_LIST)) {
  console.warn('⚠ hiveku-claude-plugin not beside this repo — the reads that bill the account NOT checked.');
} else {
  const classes = JSON.parse(readFileSync(PAID_READS_LIST, 'utf8'));
  paidReads = [...classes._lists.metered, ...classes._lists.neverAutoApprove].flatMap((key) => classes[key]);
  for (const name of paidReads) {
    if (asked.has(name) || denied.has(name)) continue;
    const approving = rules.filter((rule) => toRe(rule.replace('mcp__hiveku__', '')).test(name));
    if (approving.length) {
      problems.push(
        `${name} bills the account and ${approving.join(', ')} approves it unasked — add it to the end of HIVEKU_ASK.`,
      );
    }
  }
}

// ── (c) reads only ────────────────────────────────────────────────────────
if (!existsSync(REGISTRY)) {
  console.warn(
    '⚠ tool registry not built (../hiveku-mcp-api-server/dist) — syntax checked, ' +
      'read-only NOT verified. Run `npm run build` there to enable the full check.',
  );
} else {
  const require_ = createRequire(import.meta.url);
  const { olympusTools, hivekuMetaTools } = require_(REGISTRY);
  const all = [...olympusTools, ...hivekuMetaTools];
  const approved = new Set();
  for (const rule of rules) {
    const re = toRe(rule.replace('mcp__hiveku__', ''));
    for (const t of all) if (re.test(t.name)) approved.add(t.name);
  }
  // A denied name is not approved, whatever the globs matched. Nor is an asked
  // one: Claude Code evaluates deny, then ask, then allow, so it prompts.
  for (const name of denied) approved.delete(name);
  for (const name of asked) approved.delete(name);

  // An ask rule naming no tool gates nothing, silently. A warning, not a
  // failure: the local registry build can predate a tool the server has.
  // hiveku_batch is served by the MCP server's own handler (src/tools/local-tools.ts),
  // not the Olympus registry this reads, so name it here as known, as the reads that bill above are.
  const pendingTools = existsSync(PENDING_TOOLS_MODULE.pathname)
    ? [...((await import(PENDING_TOOLS_MODULE.href)).PENDING_TOOLS?.keys() ?? [])]
    : [];
  // A tool the live server serves (the plugin's index) is known too, though no Olympus registry entry names it.
  let liveTools = [];
  if (existsSync(PLUGIN_TOOL_INDEX)) {
    const index = JSON.parse(readFileSync(PLUGIN_TOOL_INDEX, 'utf8'));
    const entries = Array.isArray(index) ? index : (index.tools ?? []);
    liveTools = entries.map((entry) => (typeof entry === 'string' ? entry : entry?.name)).filter(Boolean);
  }
  const known = new Set([...all.map((t) => t.name), 'hiveku_batch', ...paidReads, ...pendingTools, ...liveTools]);
  const unknownAsk = [...asked].filter((n) => !known.has(n));
  if (unknownAsk.length) {
    console.warn(
      `⚠ ask rule(s) naming no tool in the local registry build: ${unknownAsk.join(', ')} — ` +
        'a typo, or a build older than the server (run `npm run build` in ../hiveku-mcp-api-server).',
    );
  }

  // A tool is auto-approvable only if the server declares it a read: method GET,
  // or an explicit readOnlyHint, or a POST vetted by name above.
  const leaked = all.filter(
    (t) =>
      approved.has(t.name) &&
      t.mapping &&
      t.mapping.method !== 'GET' &&
      t.readOnlyHint !== true &&
      !POST_READS.has(t.name) &&
      !FEEDBACK_QUEUE_WRITES.has(t.name),
  );
  for (const t of leaked) {
    problems.push(
      `${t.name} (${t.mapping.method}) is AUTO-APPROVED — the allow-list is documented as reads only. ` +
      'If it really is a read, add it to POST_READS with the route checked; otherwise deny it by name.',
    );
  }
  if (problems.length === 0) {
    const queueWrites = [...approved].filter((n) => FEEDBACK_QUEUE_WRITES.has(n)).length;
    console.log(
      `✓ ${rules.length} allow rules, ${denied.size} denied, ${asked.size} ask — ${approved.size - queueWrites} read tools auto-approved` +
        (queueWrites ? `, ${queueWrites} feedback-queue writes by name, 0 other mutations` : ', 0 mutations'),
    );
  }
}

if (problems.length) {
  console.error(`\n✖ ${problems.length} permission-rule problem(s) in src/knowledge.ts:\n`);
  for (const p of problems) console.error('   ' + p);
  console.error(
    '\n   Fix: use glob syntax (mcp__hiveku__*_get), and never let a glob span a\n' +
      '   mutating tool — enumerate the safe names instead (see the _status block).\n',
  );
  process.exit(1);
}
