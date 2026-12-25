/**
 * High-level Hiveku site-project VCS & local-env operations, each a thin
 * wrapper over one MCP tool.
 */

import { randomUUID } from 'crypto';
import { HivekuMcpClient, McpToolError } from './mcpClient';
import type { CmsProviderKind, ExternalPlatform } from './projectKind';
import type { CommitFile, ManifestEntry } from './workspace';

export interface ProjectSummary {
  id: string;
  name: string;
  slug?: string;
  project_type?: string;
  external_platform?: ExternalPlatform | null;
  cms_provider?: CmsProviderKind | null;
  external_website_url?: string | null;
}

export interface SiteSummary extends ProjectSummary {
  subdomain?: string;
  custom_domain?: string | null;
}

export interface ProjectDetail {
  id?: string;
  name?: string;
  [k: string]: unknown;
}

export interface StatusResult {
  changed: Array<{ path: string }>;
  only_local: Array<{ path: string }>;
  only_remote: Array<{ path: string }>;
  same_count: number;
  /** Files Your site has and leaves out of its download, as ones that hold a key, among those not in `local`: never in only_remote. */
  left_out_of_download: Array<{ path: string }>;
}

export interface CommitSummary {
  id: string;
  branch_name: string;
  message: string;
  checkpoint_hash: string | null;
  files_committed: number;
  files_deleted: number;
  created_at: string;
  /** True when a branch commit with NO files promoted the branch's working tree into this commit. */
  promoted?: boolean;
  kind?: string;
  revertable?: boolean;
  /** A branch commit that left Hiveku's own files out names them here (VE-X28); read with serverManagedSkipped(). */
  skipped?: unknown;
}

export interface BranchVsMain {
  state: 'has_changes' | 'matches_main' | 'all_merged_behind' | 'no_changes_yet' | 'unknown';
  unmerged_files: number | null;
  added: number | null;
  modified: number | null;
  removed: number | null;
  main_ahead_files: number | null;
  total_diff_files: number | null;
  has_new_work_since_merge?: boolean;
  sample_paths?: string[];
  compared_to?: string;
}

export interface BranchRef {
  branch_name: string;
  head_commit_id: string | null;
  is_default: boolean;
  ahead?: number | null;
  behind?: number | null;
  behind_branch?: string | null;
  description?: string | null;
  updated_at?: string;
  vs_main?: BranchVsMain | null;
  last_edited_by?: { kind?: string; name?: string | null; is_agent?: boolean } | null;
  /** The branch's working tree has edits not yet promoted into a commit. */
  uncommitted?: boolean;
  /** Short fingerprint of the working tree; null when unknown. */
  working_tree_etag?: string | null;
}

export interface CheckoutTree {
  branch_name: string;
  files: Array<{ path: string; content: string; encoding: 'utf-8' | 'base64' }>;
  head_commit_id?: string | null;
  working_tree_etag?: string | null;
  uncommitted?: boolean;
  next_cursor?: string | null;
  total_files?: number;
  /** The ones of this page that Hiveku lost the picture of: counted, and not among `files`. */
  asset_store_missing_paths?: string[];
  /** Set by checkoutTree: not all of Hiveku's files came, however often it was read. */
  partial?: boolean;
}

export interface MergeResult {
  merged_branch: string;
  /** The branch the merge landed on (`main` unless `into` was passed). */
  merged_into: string;
  applied: string[];
  auto_merged: string[];
  deleted: string[];
  conflicts: string[];
  conflict_details: Record<string, string>;
  commit: CommitSummary | null;
}

export interface CompareEntry {
  path: string;
  status: 'added' | 'removed' | 'modified';
}

export interface CompareResult {
  from: string;
  to: string;
  added: number;
  removed: number;
  modified: number;
  entries: CompareEntry[];
}

export interface PruneResult {
  scanned: number;
  referenced: number;
  orphaned: string[];
  deleted: number;
  dry_run: boolean;
}

function unwrap<T>(payload: unknown): T {
  if (payload && typeof payload === 'object' && 'data' in (payload as Record<string, unknown>)) {
    return (payload as { data: T }).data;
  }
  return payload as T;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

/** `{ branch }` for a non-main branch, `{}` for main/empty. */
export function branchArg(branch?: string | null): { branch?: string } {
  const b = (branch ?? '').trim();
  return b && b !== 'main' ? { branch: b } : {};
}

/** `promoted` from a project_vcs_commit response (inside data or hoisted beside data). */
export function readPromoted(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const root = raw as Record<string, unknown>;
  const data = root.data && typeof root.data === 'object' ? (root.data as Record<string, unknown>) : undefined;
  return data?.promoted === true || root.promoted === true;
}

/** A sibling of `data` (e.g. `working_tree_etag`) that unwrap() drops; checked inside `data` first, then at the root. */
export function readSibling<T>(raw: unknown, key: string): T | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const root = raw as Record<string, unknown>;
  const data = root.data && typeof root.data === 'object' ? (root.data as Record<string, unknown>) : undefined;
  if (data && key in data) return data[key] as T;
  if (key in root) return root[key] as T;
  return undefined;
}

/** The account's website projects (code you can download and version-control). */
export async function sitesList(client: HivekuMcpClient): Promise<SiteSummary[]> {
  const res = await client.callToolJson<unknown>('sites_list', { limit: 100 });
  const list = unwrap<SiteSummary[]>(res);
  return Array.isArray(list) ? list : [];
}

/** Read project metadata (used to follow project renames on pull). */
export async function projectGet(client: HivekuMcpClient, projectId: string): Promise<ProjectDetail> {
  const res = await client.callToolJson<unknown>('project_get', { project_id: projectId });
  return (unwrap<ProjectDetail>(res) as ProjectDetail) ?? {};
}

export interface SnapshotResult {
  download_url: string;
  file_count: number;
  compression: 'gzip' | 'none';
  /** The files the answer says are missing from the download although Hiveku has them. */
  not_packed: NotPacked;
}

/** Files Hiveku has and left out of a download. `cut`: it counted more than it named, so any file may be one. */
export interface NotPacked {
  paths: string[];
  cut: boolean;
}

/**
 * Read them from the answer or from the list Hiveku packs with the download (download.ts onPackedList); both have the same
 * names. A download leaves out files that look like keys (`left_out`), since its link works for anyone who holds it, and
 * pictures it could not read or had no room for. The answer names at most 200 of a kind and counts them all; the packed
 * list names every one. Both leave a list away when it is empty.
 */
export function readNotPacked(raw: unknown): NotPacked {
  const from = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const paths: string[] = [];
  let cut = false;
  for (const [list, total] of [
    ['left_out', 'left_out_count'],
    ['unreadable_asset_paths', ''],
    ['over_limit_asset_paths', 'over_limit_asset_count'],
  ]) {
    const entries = Array.isArray(from[list]) ? (from[list] as unknown[]) : [];
    const named = strings(entries.map((e) => (e && typeof e === 'object' ? (e as { path?: unknown }).path : e)))
      .map((p) => p.replace(/^(?:\.?\/)+/, ''))
      .filter(Boolean);
    paths.push(...named);
    if (named.length < Math.max(entries.length, Number(from[total]) || 0)) cut = true;
  }
  return { paths, cut };
}

interface JobStatus {
  status: string;
  terminal?: boolean;
  progress?: number;
  progress_message?: string;
  result?: unknown;
  error?: string;
}

/**
 * Returns a short-lived signed URL for the project's tarball. Runs as a
 * background job and long-polls server-side via job_status_get.
 */
export async function snapshotUrl(
  client: HivekuMcpClient,
  projectId: string,
  includeAssets: boolean,
  onProgress?: (note: string) => void,
  opts?: { fresh?: boolean },
): Promise<SnapshotResult> {
  const keySuffix = opts?.fresh ? randomUUID() : String(Math.floor(Date.now() / (10 * 60 * 1000)));
  const started = await client.callToolJson<unknown>('project_files_snapshot_async', {
    project_id: projectId,
    include_assets: includeAssets,
    compress: 'gzip',
    idempotency_key: `vscode-download:${projectId}:${includeAssets ? 'assets' : 'code'}:${keySuffix}`,
  });
  const { job_id: jobId } = unwrap<{ job_id?: string }>(started);
  if (!jobId) throw new Error('Snapshot job did not return a job_id');

  const deadline = Date.now() + 15 * 60 * 1000;
  for (;;) {
    if (Date.now() > deadline) {
      throw new Error('Snapshot timed out after 15 minutes - the project may be too large to package.');
    }
    const raw = await client.callToolJson<unknown>('job_status_get', {
      job_id: jobId,
      wait_seconds: 20,
    });
    const job = unwrap<JobStatus>(raw);

    if (job.terminal || ['succeeded', 'failed', 'cancelled', 'timed_out'].includes(job.status)) {
      if (job.status !== 'succeeded') {
        throw new Error(`Snapshot ${job.status}${job.error ? `: ${job.error}` : ''}`);
      }
      const result = job.result as { data?: SnapshotResult } | SnapshotResult | undefined;
      const snap = (result as { data?: SnapshotResult })?.data ?? (result as SnapshotResult);
      if (!snap?.download_url) throw new Error('Snapshot succeeded but returned no download_url');
      return { ...snap, not_packed: readNotPacked(snap) };
    }

    if (onProgress) {
      const pct = typeof job.progress === 'number' ? ` ${job.progress}%` : '';
      onProgress(`building snapshot${pct}${job.progress_message ? ` - ${job.progress_message}` : ''}`);
    }
  }
}

export async function filesStatus(
  client: HivekuMcpClient,
  projectId: string,
  local: ManifestEntry[],
): Promise<StatusResult> {
  const res = await client.callToolJson<unknown>('project_files_status', {
    project_id: projectId,
    local,
  });
  const data = unwrap<Partial<StatusResult>>(res);
  return {
    changed: data.changed ?? [],
    only_local: data.only_local ?? [],
    only_remote: data.only_remote ?? [],
    same_count: data.same_count ?? 0,
    left_out_of_download: data.left_out_of_download ?? [],
  };
}

export async function vcsCommit(
  client: HivekuMcpClient,
  projectId: string,
  message: string,
  files: CommitFile[],
  deletedFiles: string[],
  branch?: string,
  opts?: { source?: 'vscode'; allowEmptyMain?: boolean },
): Promise<CommitSummary> {
  const onBranch = 'branch' in branchArg(branch);
  if (!onBranch && files.length === 0 && deletedFiles.length === 0 && !opts?.allowEmptyMain) {
    throw new Error('Nothing to commit on main (a commit with no files only promotes a branch working tree).');
  }
  const res = await client.callToolJson<unknown>('project_vcs_commit', {
    project_id: projectId,
    message,
    files,
    deletedFiles,
    ...branchArg(branch),
    ...(opts?.source ? { source: opts.source } : {}),
  });
  const commit = unwrap<CommitSummary>(res);
  return { ...commit, promoted: readPromoted(res) };
}

export interface BulkSaveSummary {
  total: number;
  succeeded: number;
  failed: number;
  created: number;
  updated: number;
  soft_deleted: number;
  duplicates_dropped: number;
}

/**
 * A file the save left out: it has no `results` row and Hiveku kept no copy.
 * reason `server_managed` is one of Hiveku's own files (VE-X28, branch saves);
 * the other reasons are key and secret files (protected-project-paths.ts).
 */
export interface LeftOutEntry {
  path: string;
  reason: string;
}

export interface BulkSaveResult {
  summary: BulkSaveSummary;
  /** `stored_path`: where Hiveku put it. On Your site a folder keeps the spelling it has there, so it can differ from `path`. */
  results: Array<{ path: string; ok: boolean; error?: string; version?: number; stored_path?: string }>;
  working_tree_etag?: string | null;
  preview_effect?: unknown;
  partial: boolean;
  remaining_paths: string[];
  /** Every `left_out` entry of the answer (empty when none). */
  left_out: LeftOutEntry[];
}

/** The `left_out` entries of a save answer that carry a string path and reason; anything else is dropped. */
export function readLeftOutEntries(raw: unknown): LeftOutEntry[] {
  const list = readSibling<unknown>(raw, 'left_out');
  if (!Array.isArray(list)) return [];
  const out: LeftOutEntry[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const { path: p, reason } = entry as { path?: unknown; reason?: unknown };
    if (typeof p === 'string' && p && typeof reason === 'string') out.push({ path: p, reason });
  }
  return out;
}

/** The paths a branch commit names in `skipped.server_managed_paths` (VE-X28); empty when none. */
export function serverManagedSkipped(commit: { skipped?: unknown } | undefined): string[] {
  const skipped = commit?.skipped;
  if (!skipped || typeof skipped !== 'object') return [];
  return strings((skipped as { server_managed_paths?: unknown }).server_managed_paths);
}

/** Hiveku's codes for one file it will not take as it is, with the file's name beside them. */
const NEVER_TAKEN = new Set(['protected_file', 'invalid_file_path', 'base64_not_utf8_text', 'editor_map_lock_refused']);
/** Its codes for a full storage, which only a deletion changes. */
const STORAGE_FULL = new Set(['storage_limit_reached', 'media_storage_limit', 'media_storage_safety_limit']);

/**
 * The ones of `sent` that a failed save says Hiveku never takes. Only by the codes above: any other failure, also one that
 * names a file, may be over the next time, or be about who saves.
 */
export function neverTaken(e: unknown, sent: string[]): string[] {
  const answer = (e instanceof McpToolError ? e.payload : undefined) as { details?: unknown } | undefined;
  const d = (answer?.details ?? {}) as { code?: string; file_path?: unknown; protected_files?: unknown };
  if (STORAGE_FULL.has(d.code ?? '')) return sent;
  if (!NEVER_TAKEN.has(d.code ?? '')) return [];
  const named = [d.file_path, ...(Array.isArray(d.protected_files) ? d.protected_files.map((f: { path?: unknown } | null) => f?.path) : [])];
  return sent.filter((p) => named.includes(p));
}

export async function filesBulkSave(
  client: HivekuMcpClient,
  projectId: string,
  files: CommitFile[],
  message?: string,
  branch?: string,
): Promise<BulkSaveResult> {
  const res = await client.callToolJson<unknown>('project_files_bulk_save', {
    project_id: projectId,
    files: files.map((f) => ({ path: f.path, content: f.content, encoding: f.encoding })),
    ...(message ? { commit_message: message } : {}),
    ...branchArg(branch),
  });
  const data = unwrap<Partial<BulkSaveResult>>(res);
  const s = (data.summary ?? {}) as Partial<BulkSaveSummary>;
  return {
    summary: {
      total: s.total ?? files.length,
      succeeded: s.succeeded ?? 0,
      failed: s.failed ?? 0,
      created: s.created ?? 0,
      updated: s.updated ?? 0,
      soft_deleted: s.soft_deleted ?? 0,
      duplicates_dropped: s.duplicates_dropped ?? 0,
    },
    results: Array.isArray(data.results) ? data.results : [],
    working_tree_etag: readSibling<string | null>(res, 'working_tree_etag'),
    preview_effect: readSibling<unknown>(res, 'preview_effect'),
    partial: readSibling<boolean>(res, 'partial') === true,
    remaining_paths: (() => {
      const raw = readSibling<unknown>(res, 'remaining_paths');
      return Array.isArray(raw) ? raw.filter((p): p is string => typeof p === 'string') : [];
    })(),
    left_out: readLeftOutEntries(res),
  };
}

/** False: Hiveku kept the file. It does that where a save has just put one under the old name of its folder. */
export async function fileDelete(
  client: HivekuMcpClient,
  projectId: string,
  filePath: string,
  branch?: string,
): Promise<boolean> {
  const res = await client.callToolJson<unknown>('project_file_delete', {
    project_id: projectId,
    file_path: filePath,
    ...branchArg(branch),
  });
  return readSibling(res, 'deleted') !== false;
}

/** `stored`: where it is. `newer`: Hiveku kept a newer picture there, and did not take this one. `had`: it had this one by this name, and changed nothing. */
export async function assetsUpload(
  client: HivekuMcpClient,
  projectId: string,
  filePath: string,
  base64Content: string,
  mimeType?: string,
): Promise<{ stored: string; newer: boolean; had: boolean }> {
  const res = await client.callToolJson<unknown>('assets_upload', {
    project_id: projectId,
    file_path: filePath,
    content: base64Content,
    ...(mimeType ? { mime_type: mimeType } : {}),
    source_type: 'vscode_push',
  });
  const asset = unwrap<{ file_path?: string; asset_status?: string } | null>(res);
  return { stored: asset?.file_path ?? filePath, newer: asset?.asset_status === 'asset_newer', had: asset?.asset_status === 'already_in_store' };
}

export async function vcsBranchCreate(
  client: HivekuMcpClient,
  projectId: string,
  name: string,
  from?: string,
): Promise<BranchRef> {
  const res = await client.callToolJson<unknown>('project_vcs_branch_create', {
    project_id: projectId,
    name,
    ...(from ? { from } : {}),
  });
  return unwrap<BranchRef>(res);
}

export async function vcsCheckout(
  client: HivekuMcpClient,
  projectId: string,
  branch: string,
  page?: { limit: number; cursor?: string | null },
): Promise<CheckoutTree> {
  const res = await client.callToolJson<unknown>('project_vcs_checkout', {
    project_id: projectId,
    branch,
    ...(page ? { limit: page.limit } : {}),
    ...(page?.cursor ? { cursor: page.cursor } : {}),
  });
  return unwrap<CheckoutTree>(res);
}

export async function vcsMerge(
  client: HivekuMcpClient,
  projectId: string,
  branch: string,
  message?: string,
  into?: string,
): Promise<MergeResult> {
  const res = await client.callToolJson<unknown>('project_vcs_merge', {
    project_id: projectId,
    branch,
    ...(message ? { message } : {}),
    ...(into ? { into } : {}),
  });
  return unwrap<MergeResult>(res);
}

export interface DiffFileSide {
  content?: string;
  encoding?: 'utf-8' | 'base64';
  hash?: string;
  tooLarge?: boolean;
}

export interface DiffFileResult {
  from: string;
  to: string;
  path: string;
  status: 'added' | 'removed' | 'modified' | 'unchanged' | 'missing' | 'same';
  base: DiffFileSide | null;
  head: DiffFileSide | null;
}

export async function vcsDiffFile(
  client: HivekuMcpClient,
  projectId: string,
  from: string,
  to: string,
  filePath: string,
): Promise<DiffFileResult> {
  const res = await client.callToolJson<unknown>('project_vcs_diff_file', {
    project_id: projectId,
    from,
    to,
    path: filePath,
  });
  const d = unwrap<Partial<DiffFileResult>>(res) ?? {};
  return {
    from: d.from ?? from,
    to: d.to ?? to,
    path: d.path ?? filePath,
    status: d.status ?? 'same',
    base: d.base ?? null,
    head: d.head ?? null,
  };
}

export function diffSideText(side: DiffFileSide | null): string {
  if (!side) return '';
  if (side.tooLarge) return '(file over 1 MB — too large to show)';
  if (side.encoding === 'base64') return '(binary file — no text diff)';
  return typeof side.content === 'string' ? side.content : '';
}

export async function vcsCompare(
  client: HivekuMcpClient,
  projectId: string,
  from: string,
  to: string,
): Promise<CompareResult> {
  const res = await client.callToolJson<unknown>('project_vcs_compare', {
    project_id: projectId,
    from,
    to,
  });
  return unwrap<CompareResult>(res);
}

export async function vcsPrune(
  client: HivekuMcpClient,
  projectId: string,
  dryRun = true,
): Promise<PruneResult> {
  const res = await client.callToolJson<unknown>('project_vcs_prune', {
    project_id: projectId,
    dry_run: dryRun,
  });
  return unwrap<PruneResult>(res);
}

export async function vcsRevert(
  client: HivekuMcpClient,
  projectId: string,
  branch: string,
  commitId: string,
  expectedHeadCommitId?: string | null,
  message?: string,
): Promise<CommitSummary> {
  const res = await client.callToolJson<unknown>('project_vcs_revert', {
    project_id: projectId,
    branch,
    commit_id: commitId,
    ...(expectedHeadCommitId ? { expected_head_commit_id: expectedHeadCommitId } : {}),
    ...(message ? { message } : {}),
  });
  return unwrap<CommitSummary>(res);
}

export async function vcsHistory(
  client: HivekuMcpClient,
  projectId: string,
  limit = 100,
  branch?: string,
): Promise<CommitSummary[]> {
  const res = await client.callToolJson<unknown>('project_vcs_history', {
    project_id: projectId,
    limit,
    ...(branch ? { branch } : {}),
  });
  const list = unwrap<CommitSummary[]>(res);
  return Array.isArray(list) ? list : [];
}

/** Also lazily initializes the project's VCS (`main` ref + initial commit). */
export async function vcsBranches(client: HivekuMcpClient, projectId: string): Promise<BranchRef[]> {
  const res = await client.callToolJson<unknown>('project_vcs_branches', { project_id: projectId });
  const list = unwrap<BranchRef[]>(res);
  return Array.isArray(list) ? list : [];
}

// ── Native pull requests ─────────────────────────────────────────────────────

export interface PullRequest {
  id: string;
  number: number;
  status: 'open' | 'merged' | 'closed';
  source_branch: string;
  target_branch: string;
  title: string;
  description: string | null;
  created_at: string;
  merged_at: string | null;
  closed_at: string | null;
  is_draft?: boolean;
  author_name?: string | null;
  comment_count?: number;
  review_status?: ReviewStatus | null;
  checks?: ReviewChecks | null;
  branch_archived?: boolean | null;
  restorable_until?: string | null;
  mergeable_state?: MergeableState | null;
  conflicts_with?: number[] | null;
}

export type MergeableState = 'clean' | 'conflicts' | 'unknown';

export interface PrCollision {
  number: number;
  title?: string | null;
  files?: Array<{ path: string; kind: string }>;
  order?: 'this_first' | 'other_first';
}

export interface Mergeable {
  state: MergeableState;
  reason?: string | null;
  conflicts_with_target?: Array<{ path: string; kind: string }>;
  conflicts_with_prs?: PrCollision[];
  overlaps_with_prs?: PrCollision[];
  checked_at?: string | null;
  stale?: boolean;
  truncated?: boolean;
}

export interface ReviewStatus {
  required: boolean;
  approved: boolean | null;
  blocked: boolean;
  ready: boolean | null;
  approvals?: Array<{ by?: string | null; stale?: boolean }>;
  changes_requested_by?: string[];
  stale_approvals?: number | null;
  source_fingerprint?: string | null;
}

export interface PullRequestDetail {
  pr: PullRequest;
  diff: CompareResult | null;
  diff_error?: string | null;
  changes?: CompareResult | null;
  changes_error?: string | null;
  mergeable?: Mergeable | null;
  review_status?: ReviewStatus | null;
  checks?: ReviewChecks | null;
}

export interface ReviewCheckRun {
  name: string;
  status: 'passed' | 'failed' | 'warning';
  summary: string;
}

export interface ReviewChecks {
  state: 'running' | 'passed' | 'failed';
  current: boolean | null;
  session_id: string | null;
  runs: ReviewCheckRun[];
}

export async function vcsPrList(
  client: HivekuMcpClient,
  projectId: string,
  status?: 'open' | 'merged' | 'closed',
): Promise<PullRequest[]> {
  const res = await client.callToolJson<unknown>('project_vcs_pr_list', {
    project_id: projectId,
    ...(status ? { status } : {}),
  });
  const list = unwrap<PullRequest[]>(res);
  return Array.isArray(list) ? list : [];
}

export async function vcsPrGet(
  client: HivekuMcpClient,
  projectId: string,
  num: number,
): Promise<PullRequestDetail> {
  const res = await client.callToolJson<unknown>('project_vcs_pr_get', {
    project_id: projectId,
    number: num,
  });
  return unwrap<PullRequestDetail>(res);
}

export async function vcsPrCreate(
  client: HivekuMcpClient,
  projectId: string,
  sourceBranch: string,
  title: string,
  targetBranch?: string,
  description?: string,
): Promise<PullRequest> {
  const res = await client.callToolJson<unknown>('project_vcs_pr_create', {
    project_id: projectId,
    source_branch: sourceBranch,
    title,
    ...(targetBranch ? { target_branch: targetBranch } : {}),
    ...(description ? { description } : {}),
  });
  return unwrap<PullRequest>(res);
}

export interface PrMergeResult {
  pr: PullRequest;
  merge: MergeResult;
  branch_archive?: BranchArchiveOutcome;
  relabel_failed?: true;
}

export async function vcsPrMerge(
  client: HivekuMcpClient,
  projectId: string,
  num: number,
  message?: string,
): Promise<PrMergeResult> {
  const res = await client.callToolJson<unknown>('project_vcs_pr_merge', {
    project_id: projectId,
    number: num,
    ...(message ? { message } : {}),
  });
  const out = unwrap<PrMergeResult>(res);
  return readSibling<boolean>(res, 'relabel_failed') === true ? { ...out, relabel_failed: true } : out;
}

export async function vcsPrClose(
  client: HivekuMcpClient,
  projectId: string,
  num: number,
): Promise<PullRequest> {
  const res = await client.callToolJson<unknown>('project_vcs_pr_close', {
    project_id: projectId,
    number: num,
  });
  return unwrap<PullRequest>(res);
}

export async function vcsPrReopen(
  client: HivekuMcpClient,
  projectId: string,
  num: number,
): Promise<PullRequest> {
  const res = await client.callToolJson<unknown>('project_vcs_pr_reopen', {
    project_id: projectId,
    number: num,
  });
  return unwrap<PullRequest>(res);
}

export type BranchArchiveOutcome =
  | { branch: string; archived: true; archived_at: string; restorable_until: string; archived_pr_number: number }
  | { branch: string; archived: false; reason: string };

export interface BranchConflict {
  path: string;
  kind: 'conflict' | 'binary' | 'delete' | 'too_large' | string;
  marked: string | null;
  parent_hash: string | null;
  branch_hash: string | null;
}

export interface BranchConflicts {
  branch: string;
  parent: string;
  conflicts: BranchConflict[];
}

export async function vcsConflicts(client: HivekuMcpClient, projectId: string, branch: string): Promise<BranchConflicts> {
  const res = await client.callToolJson<unknown>('project_vcs_conflicts', { project_id: projectId, branch });
  const data = unwrap<BranchConflicts>(res);
  return { ...data, conflicts: Array.isArray(data?.conflicts) ? data.conflicts : [] };
}

export interface ConflictResolution {
  path: string;
  choice: 'branch' | 'parent' | 'content';
  content?: string;
  parent_hash: string | null;
}

export interface ResolveResult {
  resolved: string[];
  parent: string;
  version: CommitSummary | null;
  remaining_conflicts: string[];
  branch: { name: string; head_commit_id: string | null };
}

export async function vcsResolve(
  client: HivekuMcpClient,
  projectId: string,
  branch: string,
  files: ConflictResolution[],
): Promise<ResolveResult> {
  const res = await client.callToolJson<unknown>('project_vcs_resolve', { project_id: projectId, branch, files });
  const data = unwrap<ResolveResult>(res);
  return { ...data, remaining_conflicts: Array.isArray(data?.remaining_conflicts) ? data.remaining_conflicts : [] };
}

export async function vcsBranchRestore(
  client: HivekuMcpClient,
  projectId: string,
  branch: string,
): Promise<{ branch: string; restored: boolean; archived_at: string | null; archived_pr_number: number | null }> {
  const res = await client.callToolJson<unknown>('project_vcs_branch_restore', { project_id: projectId, branch });
  return unwrap(res);
}

export async function vcsBranchDelete(
  client: HivekuMcpClient,
  projectId: string,
  branch: string,
  force = false,
): Promise<{ deleted: string }> {
  const res = await client.callToolJson<unknown>('project_vcs_branch_delete', {
    project_id: projectId,
    branch,
    confirm: true,
    ...(force ? { force: true } : {}),
  });
  return unwrap<{ deleted: string }>(res);
}

// ── File history & checkpoint restore ────────────────────────────────────────

export async function checkpointRestore(
  client: HivekuMcpClient,
  projectId: string,
  checkpointHash: string,
): Promise<unknown> {
  return client.callToolJson<unknown>('project_checkpoint_restore', {
    project_id: projectId,
    checkpoint_hash: checkpointHash,
  });
}

export interface FileVersion {
  version_number: number;
  is_current?: boolean;
  commit_message?: string;
  git_branch?: string;
  created_at: string;
  file_size?: number;
}

export async function fileVersions(
  client: HivekuMcpClient,
  projectId: string,
  filePath: string,
  limit = 100,
): Promise<FileVersion[]> {
  const res = await client.callToolJson<unknown>('project_file_versions', {
    project_id: projectId,
    file_path: filePath,
    limit,
  });
  const list = unwrap<FileVersion[]>(res);
  return Array.isArray(list) ? list : [];
}

export async function fileGetRaw(
  client: HivekuMcpClient,
  projectId: string,
  filePath: string,
  branch?: string,
): Promise<{ content: string; encoding: 'utf-8' | 'base64' }> {
  const res = await client.callToolJson<unknown>('project_file_get', {
    project_id: projectId,
    file_path: filePath,
    ...branchArg(branch),
  });
  const data = unwrap<Record<string, unknown>>(res) as Record<string, unknown> | undefined;
  const content = typeof data?.file_content === 'string' ? data.file_content : typeof data?.content === 'string' ? data.content : '';
  return { content, encoding: data?.encoding === 'base64' ? 'base64' : 'utf-8' };
}

export async function fileContent(
  client: HivekuMcpClient,
  projectId: string,
  filePath: string,
  branch?: string,
): Promise<string> {
  const raw = await fileGetRaw(client, projectId, filePath, branch);
  if (!raw.content) return '';
  return raw.encoding === 'base64' ? '(binary file — no text diff)' : raw.content;
}

export async function fileDiff(
  client: HivekuMcpClient,
  projectId: string,
  filePath: string,
  fromVersion: number,
): Promise<string> {
  const result = await client.callTool('project_file_diff', {
    project_id: projectId,
    file_path: filePath,
    from: fromVersion,
    format: 'unified',
  });
  const text = result?.content?.[0]?.text;
  if (typeof text !== 'string') return '(no diff)';
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const data = (parsed.data && typeof parsed.data === 'object' ? parsed.data : parsed) as Record<string, unknown>;
    if (typeof data.diff === 'string') return data.diff;
    if (typeof data.unified === 'string') return data.unified;
    return text;
  } catch {
    return text;
  }
}

export async function fileRestore(
  client: HivekuMcpClient,
  projectId: string,
  filePath: string,
  versionNumber: number,
): Promise<unknown> {
  return client.callToolJson<unknown>('project_file_restore', {
    project_id: projectId,
    file_path: filePath,
    version_number: versionNumber,
  });
}

// ── Local .env.local pull / push (development tier) ──────────────────────────

export interface WithheldSecret {
  key: string;
  reason: string;
  why: string;
}

export type RevealAnswer =
  | { kind: 'values'; values: Record<string, string>; withheld: WithheldSecret[]; notApproved: string[] }
  | { kind: 'approval_required'; token: string; approveUrl: string; withheld: WithheldSecret[] }
  | { kind: 'pending' }
  | { kind: 'refused'; code: string; message: string };

const APPROVAL_TOKEN_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const APPROVE_URL_RE = /^https:\/\/[^\s\u0000-\u001f\u007f]+$/;

function withheldList(value: unknown): WithheldSecret[] {
  return (Array.isArray(value) ? value : [])
    .filter((w): w is Record<string, unknown> => !!w && typeof w === 'object' && typeof (w as { key?: unknown }).key === 'string')
    .map((w) => ({ key: w.key as string, reason: String(w.reason ?? ''), why: String(w.why ?? w.reason ?? '') }));
}

export async function secretsReveal(
  client: HivekuMcpClient,
  projectId: string,
  tier: 'development' | 'staging' | 'production' | 'preview',
  approvalToken?: string,
): Promise<RevealAnswer> {
  let raw: unknown;
  try {
    raw = await client.callToolJson<unknown>('project_secrets_reveal', {
      project_id: projectId,
      tier,
      ...(approvalToken ? { approval_token: approvalToken } : {}),
    });
  } catch (err) {
    if (!(err instanceof McpToolError)) throw err;
    const payload = (err.payload && typeof err.payload === 'object' ? err.payload : {}) as Record<string, unknown>;
    const details = (payload.details && typeof payload.details === 'object' ? payload.details : payload) as Record<string, unknown>;
    const code = String(details.code ?? payload.code ?? details.error ?? payload.error ?? 'refused');
    if (code === 'approval_pending') return { kind: 'pending' };
    return { kind: 'refused', code, message: String(details.message ?? payload.message ?? err.message) };
  }
  const d = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  if (d.code === 'approval_required') {
    const approval = (d.approval && typeof d.approval === 'object' ? d.approval : {}) as Record<string, unknown>;
    const token = String(approval.token ?? '');
    const approveUrl = String(approval.approve_url ?? '');
    if (!APPROVAL_TOKEN_RE.test(token) || !APPROVE_URL_RE.test(approveUrl)) {
      return { kind: 'refused', code: 'unexpected_answer', message: 'The reveal asked for an approval without a usable link.' };
    }
    return { kind: 'approval_required', token, approveUrl, withheld: withheldList(d.withheld) };
  }
  if (d.values && typeof d.values === 'object' && !Array.isArray(d.values)) {
    const values: Record<string, string> = {};
    for (const [key, value] of Object.entries(d.values as Record<string, unknown>)) if (typeof value === 'string') values[key] = value;
    return { kind: 'values', values, withheld: withheldList(d.withheld), notApproved: strings(d.not_approved) };
  }
  return { kind: 'refused', code: 'unexpected_answer', message: 'The reveal answered in a shape this version does not read. Update the extension.' };
}

export async function secretSet(
  client: HivekuMcpClient,
  projectId: string,
  secrets: Record<string, string>,
  applyToPreview = true,
  tier?: 'development' | 'staging' | 'production' | 'all',
): Promise<unknown> {
  return client.callToolJson<unknown>('project_secrets_set', {
    project_id: projectId,
    secrets,
    apply_to_preview: applyToPreview,
    ...(tier ? { tier } : {}),
  });
}
