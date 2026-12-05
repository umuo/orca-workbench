import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_ROLES, ROLE_ID_PATTERN, buildRoleExport, buildRoleSnapshot, normalizeRoleConfig, parseRoleExport } from './roles.mjs';
import { DEFAULT_POLICY, computeActionDigest, computeSha256, redactSecrets } from './policy.mjs';
import { resolveApprovalEvidence, resolveDeliveryEvidence } from './approval-evidence.mjs';
import {
  RUNTIME_MODES,
  INTERACTION_MODES,
  normalizeApprovalDecision,
} from './permission-policy.mjs';
import { BUILTIN_TASK_TEMPLATES, sanitizeTaskTemplate } from './task-templates.mjs';
import {
  composeProjectMemoryPrompt,
  discoverProjectInstructionFiles,
  sanitizeMemoryEntry,
} from './project-memory.mjs';

const NORMALIZE_ROOT_CACHE_TTL_MS = 10000;
const NORMALIZE_ROOT_CACHE_MAX = 256;
const normalizeRootCache = new Map();

function normalizeProjectRootPath(dirPath) {
  if (!dirPath || typeof dirPath !== 'string' || !dirPath.trim()) return null;
  const trimmed = dirPath.trim();
  const cached = normalizeRootCache.get(trimmed);
  if (cached && Date.now() - cached.ts < NORMALIZE_ROOT_CACHE_TTL_MS) {
    return cached.value;
  }
  const resolved = path.resolve(trimmed);
  let normalized = resolved;
  try {
    normalized = existsSync(resolved) ? realpathSync(resolved) : resolved;
  } catch {
    normalized = resolved;
  }
  if (normalizeRootCache.size >= NORMALIZE_ROOT_CACHE_MAX) {
    const oldestKey = normalizeRootCache.keys().next().value;
    if (oldestKey !== undefined) normalizeRootCache.delete(oldestKey);
  }
  normalizeRootCache.set(trimmed, { value: normalized, ts: Date.now() });
  return normalized;
}

export const TASK_STATES = Object.freeze([
  'CREATED', 'BLOCKED', 'READY', 'RUNNING', 'WAITING_APPROVAL', 'WAITING_AGENT',
  'SUCCEEDED', 'FAILED', 'INTERRUPTED', 'CANCEL_REQUESTED', 'CANCELLED',
]);

export const ACCEPTANCE_STATES = Object.freeze(['pending', 'passed', 'failed', 'skipped']);

export const ALLOWED_TRANSITIONS = Object.freeze({
  CREATED: new Set(['BLOCKED', 'READY', 'CANCELLED']),
  BLOCKED: new Set(['READY', 'CANCELLED']),
  READY: new Set(['RUNNING', 'WAITING_APPROVAL', 'CANCELLED']),
  RUNNING: new Set(['WAITING_APPROVAL', 'WAITING_AGENT', 'SUCCEEDED', 'FAILED', 'INTERRUPTED', 'CANCEL_REQUESTED']),
  WAITING_APPROVAL: new Set(['RUNNING', 'READY', 'SUCCEEDED', 'FAILED', 'CANCEL_REQUESTED', 'CANCELLED']),
  WAITING_AGENT: new Set(['RUNNING', 'SUCCEEDED', 'FAILED', 'INTERRUPTED', 'CANCEL_REQUESTED']),
  CANCEL_REQUESTED: new Set(['CANCELLED', 'INTERRUPTED']),
  INTERRUPTED: new Set(['READY', 'CANCELLED']),
  FAILED: new Set(['READY', 'CANCELLED']),
  SUCCEEDED: new Set([]),
  CANCELLED: new Set([]),
});

export function assertTransition(fromState, toState) {
  const allowed = ALLOWED_TRANSITIONS[fromState];
  if (!allowed || !allowed.has(toState)) {
    const err = new Error(`Invalid task state transition: ${fromState} -> ${toState}`);
    err.code = 'INVALID_STATE_TRANSITION';
    throw err;
  }
}

export class TaskStore {
  constructor(file, options = {}) {
    this.db = new DatabaseSync(file);
    this.policy = { ...DEFAULT_POLICY, ...(options.policy ?? {}) };
    this.listeners = new Set();
    this.activeTestsByRun = new Map();
    this.#initSchema();
    this.#seedDefaultRoles();
    this.#reconcileOnBoot();
  }

  #ensureColumn(table, column, definition) {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
    if (!cols.includes(column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  #initSchema() {
    this.db.exec(`
      PRAGMA foreign_keys=ON;
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=5000;
      PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS sa_roles (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        profile_id TEXT NOT NULL,
        instructions TEXT NOT NULL DEFAULT '',
        mode TEXT NOT NULL DEFAULT 'read-only',
        updated TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS sa_runs (
        id TEXT PRIMARY KEY,
        goal TEXT NOT NULL,
        conversation TEXT,
        mentions_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'ACTIVE',
        budget_json TEXT NOT NULL DEFAULT '{}',
        project_root TEXT,
        repair_rounds INTEGER NOT NULL DEFAULT 0,
        created TEXT DEFAULT CURRENT_TIMESTAMP,
        updated TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS sa_tasks (
        id TEXT PRIMARY KEY,
        run TEXT NOT NULL REFERENCES sa_runs(id),
        plan_key TEXT NOT NULL,
        spec TEXT NOT NULL,
        state TEXT NOT NULL,
        result TEXT,
        acceptance_state TEXT NOT NULL DEFAULT 'pending',
        parent_id TEXT,
        role_id TEXT,
        kind TEXT NOT NULL DEFAULT 'execute',
        workspace_id TEXT,
        depth INTEGER NOT NULL DEFAULT 1,
        retry_count INTEGER NOT NULL DEFAULT 0,
        max_retries INTEGER NOT NULL DEFAULT 2,
        version INTEGER NOT NULL DEFAULT 1,
        waiting_reason TEXT,
        created TEXT DEFAULT CURRENT_TIMESTAMP,
        updated TEXT DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(run, plan_key)
      );
      CREATE TABLE IF NOT EXISTS sa_task_dependencies (
        task_id TEXT NOT NULL REFERENCES sa_tasks(id),
        depends_on_task_id TEXT NOT NULL REFERENCES sa_tasks(id),
        PRIMARY KEY (task_id, depends_on_task_id)
      );
      CREATE TABLE IF NOT EXISTS sa_attempts (
        id TEXT PRIMARY KEY,
        task TEXT NOT NULL REFERENCES sa_tasks(id),
        attempt_no INTEGER NOT NULL DEFAULT 1,
        session TEXT,
        state TEXT NOT NULL,
        idempotency_key TEXT UNIQUE,
        started TEXT DEFAULT CURRENT_TIMESTAMP,
        ended TEXT
      );
      CREATE TABLE IF NOT EXISTS sa_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT,
        run_id TEXT,
        task TEXT NOT NULL REFERENCES sa_tasks(id),
        attempt TEXT,
        agent_id TEXT,
        type TEXT NOT NULL,
        payload TEXT NOT NULL,
        created TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS sa_requests (
        request TEXT PRIMARY KEY,
        conversation TEXT NOT NULL,
        goal TEXT NOT NULL,
        team TEXT NOT NULL,
        state TEXT NOT NULL,
        run TEXT REFERENCES sa_runs(id),
        created TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS sa_artifacts (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES sa_runs(id),
        task_id TEXT NOT NULL REFERENCES sa_tasks(id),
        attempt_id TEXT,
        kind TEXT NOT NULL,
        uri TEXT,
        sha256 TEXT NOT NULL,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        content TEXT,
        created TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS sa_approvals (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES sa_runs(id),
        task_id TEXT REFERENCES sa_tasks(id),
        attempt_id TEXT,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        action_digest TEXT NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}',
        decision TEXT NOT NULL DEFAULT 'pending',
        expires_at TEXT NOT NULL,
        created TEXT DEFAULT CURRENT_TIMESTAMP,
        resolved_at TEXT
      );
      CREATE TABLE IF NOT EXISTS sa_workspaces (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES sa_runs(id),
        task_id TEXT REFERENCES sa_tasks(id),
        project_root TEXT NOT NULL,
        root_path TEXT NOT NULL,
        branch TEXT,
        base_commit TEXT,
        head_commit TEXT,
        status TEXT NOT NULL DEFAULT 'READY',
        diff_summary TEXT,
        conflicts_json TEXT NOT NULL DEFAULT '[]',
        created TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS sa_usage (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL REFERENCES sa_runs(id),
        task_id TEXT REFERENCES sa_tasks(id),
        attempt_id TEXT,
        agent_id TEXT,
        input_tokens INTEGER,
        output_tokens INTEGER,
        total_tokens INTEGER,
        cost_usd REAL,
        source TEXT NOT NULL DEFAULT 'unavailable',
        is_estimate INTEGER NOT NULL DEFAULT 0,
        created TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS sa_messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        run_id TEXT REFERENCES sa_runs(id),
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        mentions_json TEXT NOT NULL DEFAULT '[]',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sa_conversations (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        project_root TEXT,
        latest_run_id TEXT,
        archived INTEGER NOT NULL DEFAULT 0,
        created TEXT NOT NULL,
        updated TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sa_queued_messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        run_id TEXT,
        position INTEGER NOT NULL,
        content TEXT NOT NULL,
        mentions_json TEXT NOT NULL DEFAULT '[]',
        directives_json TEXT NOT NULL DEFAULT '{}',
        execution_mode TEXT NOT NULL DEFAULT 'step',
        team_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'queued',
        created TEXT NOT NULL,
        updated TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sa_queued_conv_pos
        ON sa_queued_messages(conversation_id, status, position);
      CREATE TABLE IF NOT EXISTS sa_conversation_queue_state (
        conversation_id TEXT PRIMARY KEY,
        paused INTEGER NOT NULL DEFAULT 0,
        pause_reason TEXT,
        pause_detail TEXT,
        updated TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sa_steers (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        run_id TEXT,
        turn_id TEXT,
        target_kind TEXT NOT NULL,
        target_agent_id TEXT NOT NULL,
        target_agent_name TEXT NOT NULL,
        target_task_id TEXT,
        driver_kind TEXT NOT NULL,
        supports_live_delivery INTEGER NOT NULL DEFAULT 0,
        content TEXT NOT NULL,
        delivery_status TEXT NOT NULL,
        delivery_detail TEXT,
        source_queue_item_id TEXT,
        delivered_at TEXT,
        applied_at TEXT,
        created TEXT NOT NULL,
        updated TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sa_steers_conv_run
        ON sa_steers(conversation_id, run_id, created);
      CREATE TABLE IF NOT EXISTS sa_deliveries (
        id TEXT PRIMARY KEY,
        work_id TEXT NOT NULL,
        run_id TEXT NOT NULL UNIQUE REFERENCES sa_runs(id),
        conversation_id TEXT,
        round_no INTEGER NOT NULL DEFAULT 1,
        title TEXT NOT NULL,
        summary TEXT,
        branch TEXT,
        commit_sha TEXT,
        merge_approval_id TEXT REFERENCES sa_approvals(id),
        diff_artifact_id TEXT,
        test_artifact_id TEXT,
        review_task_id TEXT,
        acceptance_status TEXT NOT NULL DEFAULT 'pending',
        acceptance_feedback TEXT,
        accepted_at TEXT,
        followup_run_id TEXT,
        created TEXT NOT NULL,
        updated TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sa_deliveries_work_round
        ON sa_deliveries(work_id, round_no);
      CREATE INDEX IF NOT EXISTS idx_sa_deliveries_conv
        ON sa_deliveries(conversation_id, acceptance_status);
      CREATE TABLE IF NOT EXISTS sa_legacy_followup_audit (
        id TEXT PRIMARY KEY,
        original_parent_run_id TEXT NOT NULL,
        run_id TEXT NOT NULL UNIQUE,
        work_id TEXT,
        conversation_id TEXT,
        delivery_id TEXT,
        delivery_acceptance_status TEXT,
        delivery_followup_run_id TEXT,
        canonical_run_id TEXT,
        resolution TEXT NOT NULL,
        reason TEXT NOT NULL,
        sibling_run_ids_json TEXT NOT NULL DEFAULT '[]',
        migrated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sa_legacy_followup_audit_parent
        ON sa_legacy_followup_audit(original_parent_run_id);
      CREATE INDEX IF NOT EXISTS idx_sa_legacy_followup_audit_work
        ON sa_legacy_followup_audit(work_id);
      CREATE TABLE IF NOT EXISTS sa_workflow_sessions (
        work_id TEXT PRIMARY KEY,
        conversation_id TEXT,
        mode TEXT NOT NULL,
        project_root TEXT,
        original_goal TEXT NOT NULL,
        acceptance_criteria TEXT NOT NULL DEFAULT '',
        executor_agent_id TEXT NOT NULL,
        verifier_agent_id TEXT NOT NULL,
        current_run_id TEXT,
        current_round_no INTEGER NOT NULL DEFAULT 1,
        phase TEXT NOT NULL DEFAULT 'developing',
        owner_role TEXT NOT NULL DEFAULT 'executor',
        owner_label TEXT NOT NULL DEFAULT '',
        next_step TEXT NOT NULL DEFAULT '',
        paused INTEGER NOT NULL DEFAULT 0,
        pause_reason TEXT,
        blocking_reason TEXT,
        max_rounds INTEGER NOT NULL DEFAULT 4,
        user_guidance_json TEXT NOT NULL DEFAULT '[]',
        test_command TEXT,
        target_branch TEXT,
        created TEXT NOT NULL,
        updated TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sa_workflow_sessions_conv
        ON sa_workflow_sessions(conversation_id, updated);
      CREATE TABLE IF NOT EXISTS sa_handoffs (
        id TEXT PRIMARY KEY,
        work_id TEXT NOT NULL,
        run_id TEXT NOT NULL UNIQUE,
        delivery_id TEXT UNIQUE,
        conversation_id TEXT,
        round_no INTEGER NOT NULL DEFAULT 1,
        original_goal TEXT NOT NULL,
        acceptance_criteria TEXT NOT NULL DEFAULT '',
        base_commit TEXT,
        candidate_commit TEXT,
        branch TEXT,
        diff_artifact_id TEXT,
        diff_summary TEXT,
        executor_agent_id TEXT,
        executor_task_id TEXT,
        executor_test_artifact_id TEXT,
        executor_test_json TEXT NOT NULL DEFAULT 'null',
        prior_failed_checks_json TEXT NOT NULL DEFAULT '[]',
        prior_feedback TEXT,
        user_guidance_json TEXT NOT NULL DEFAULT '[]',
        verifier_agent_id TEXT,
        verifier_task_id TEXT,
        verifier_workspace_path TEXT,
        verifier_checked_out_commit TEXT,
        verdict TEXT NOT NULL DEFAULT 'pending',
        verdict_summary TEXT,
        verdict_feedback TEXT,
        blocking_reason TEXT,
        executed_checks_json TEXT NOT NULL DEFAULT '[]',
        failing_cases_json TEXT NOT NULL DEFAULT '[]',
        repro_evidence TEXT,
        verification_artifact_id TEXT,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        verified_at TEXT,
        created TEXT NOT NULL,
        updated TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sa_handoffs_work_round
        ON sa_handoffs(work_id, round_no);
    `);

    // Forward-compatible column migrations for existing SQLite databases (T15).
    this.#ensureColumn('sa_runs', 'conversation', 'TEXT');
    this.#ensureColumn('sa_runs', 'mentions_json', "TEXT NOT NULL DEFAULT '[]'");
    this.#ensureColumn('sa_runs', 'status', "TEXT NOT NULL DEFAULT 'ACTIVE'");
    this.#ensureColumn('sa_runs', 'budget_json', "TEXT NOT NULL DEFAULT '{}'");
    this.#ensureColumn('sa_runs', 'project_root', 'TEXT');
    this.#ensureColumn('sa_runs', 'repair_rounds', 'INTEGER NOT NULL DEFAULT 0');
    this.#ensureColumn('sa_runs', 'work_id', 'TEXT');
    this.#ensureColumn('sa_runs', 'parent_run_id', 'TEXT');
    this.#ensureColumn('sa_runs', 'delivery_round', 'INTEGER NOT NULL DEFAULT 1');
    this.#ensureColumn('sa_runs', 'workflow_mode', 'TEXT');
    this.#ensureColumn('sa_runs', 'updated', 'TEXT');
    // Extensible roles: per-role config JSON, soft delete, built-in marker and display order.
    this.#ensureColumn('sa_roles', 'config_json', "TEXT NOT NULL DEFAULT '{}'");
    this.#ensureColumn('sa_roles', 'enabled', 'INTEGER NOT NULL DEFAULT 1');
    this.#ensureColumn('sa_roles', 'builtin', 'INTEGER NOT NULL DEFAULT 0');
    this.#ensureColumn('sa_roles', 'sort_order', 'INTEGER NOT NULL DEFAULT 0');
    this.#migrateDuplicateParentRunsAndCreateIndex();

    this.#ensureColumn('sa_tasks', 'acceptance_state', "TEXT NOT NULL DEFAULT 'pending'");
    this.#ensureColumn('sa_tasks', 'parent_id', 'TEXT');
    this.#ensureColumn('sa_tasks', 'role_id', 'TEXT');
    this.#ensureColumn('sa_tasks', 'kind', "TEXT NOT NULL DEFAULT 'execute'");
    this.#ensureColumn('sa_tasks', 'workspace_id', 'TEXT');
    this.#ensureColumn('sa_tasks', 'depth', 'INTEGER NOT NULL DEFAULT 1');
    this.#ensureColumn('sa_tasks', 'retry_count', 'INTEGER NOT NULL DEFAULT 0');
    this.#ensureColumn('sa_tasks', 'max_retries', 'INTEGER NOT NULL DEFAULT 2');
    this.#ensureColumn('sa_tasks', 'version', 'INTEGER NOT NULL DEFAULT 1');
    this.#ensureColumn('sa_tasks', 'waiting_reason', 'TEXT');
    this.#ensureColumn('sa_tasks', 'created', 'TEXT');
    this.#ensureColumn('sa_tasks', 'updated', 'TEXT');

    this.#ensureColumn('sa_attempts', 'attempt_no', 'INTEGER NOT NULL DEFAULT 1');
    this.#ensureColumn('sa_attempts', 'idempotency_key', 'TEXT');

    this.#ensureColumn('sa_events', 'event_id', 'TEXT');
    this.#ensureColumn('sa_events', 'run_id', 'TEXT');
    this.#ensureColumn('sa_events', 'agent_id', 'TEXT');

    this.#ensureColumn('sa_conversations', 'manual_title', 'INTEGER NOT NULL DEFAULT 0');
    this.#ensureColumn('sa_conversations', 'runtime_mode', 'TEXT');
    this.#ensureColumn('sa_conversations', 'interaction_mode', 'TEXT');
    this.#ensureColumn('sa_conversations', 'autopilot_mode', 'INTEGER');
    this.#ensureColumn('sa_conversations', 'parent_conversation_id', 'TEXT');
    this.#ensureColumn('sa_conversations', 'fork_from_message_id', 'TEXT');

    this.#ensureColumn('sa_workflow_sessions', 'lead_session_ref', 'TEXT');
    this.#ensureColumn('sa_workflow_sessions', 'builder_session_ref', 'TEXT');
    this.#ensureColumn('sa_workflow_sessions', 'lead_worktree_path', 'TEXT');
    this.#ensureColumn('sa_workflow_sessions', 'builder_worktree_path', 'TEXT');
    this.#ensureColumn('sa_workflow_sessions', 'builder_branch', 'TEXT');
    this.#ensureColumn('sa_workflow_sessions', 'preset_id', 'TEXT');
    this.#ensureColumn('sa_workflow_sessions', 'lead_session_mode', 'TEXT');
    this.#ensureColumn('sa_workflow_sessions', 'builder_session_mode', 'TEXT');
    this.#ensureColumn('sa_workflow_sessions', 'consecutive_no_progress', 'INTEGER NOT NULL DEFAULT 0');
    this.#ensureColumn('sa_workflow_sessions', 'pending_question', 'TEXT');
    this.#ensureColumn('sa_workflow_sessions', 'token_usage_json', "TEXT NOT NULL DEFAULT '{}'");
    this.#ensureColumn('sa_workflow_sessions', 'lead_agent_name', 'TEXT');
    this.#ensureColumn('sa_workflow_sessions', 'builder_agent_name', 'TEXT');
    this.#ensureColumn('sa_workflow_sessions', 'lead_model', 'TEXT');
    this.#ensureColumn('sa_workflow_sessions', 'builder_model', 'TEXT');
    this.#ensureColumn('sa_workflow_sessions', 'auto_accept_on_pass', 'INTEGER NOT NULL DEFAULT 0');

    this.#migrateConversations();
    this.#migrateConversationLineage();

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_sa_messages_conv ON sa_messages(conversation_id);
      CREATE INDEX IF NOT EXISTS idx_sa_messages_run ON sa_messages(run_id);
      CREATE INDEX IF NOT EXISTS idx_sa_requests_conv ON sa_requests(conversation);
      CREATE INDEX IF NOT EXISTS idx_sa_requests_run ON sa_requests(run);
      CREATE INDEX IF NOT EXISTS idx_sa_tasks_run ON sa_tasks(run);
      CREATE INDEX IF NOT EXISTS idx_sa_attempts_task ON sa_attempts(task);
      CREATE INDEX IF NOT EXISTS idx_sa_events_run_seq ON sa_events(run_id, seq);
      CREATE INDEX IF NOT EXISTS idx_sa_events_task ON sa_events(task);
      CREATE INDEX IF NOT EXISTS idx_sa_artifacts_task ON sa_artifacts(task_id);
      CREATE INDEX IF NOT EXISTS idx_sa_artifacts_run ON sa_artifacts(run_id);
      CREATE INDEX IF NOT EXISTS idx_sa_approvals_run ON sa_approvals(run_id);
      CREATE INDEX IF NOT EXISTS idx_sa_approvals_task ON sa_approvals(task_id);
      CREATE INDEX IF NOT EXISTS idx_sa_workspaces_run ON sa_workspaces(run_id);
      CREATE INDEX IF NOT EXISTS idx_sa_usage_run ON sa_usage(run_id);
      CREATE INDEX IF NOT EXISTS idx_sa_runs_conv ON sa_runs(conversation);
      CREATE INDEX IF NOT EXISTS idx_sa_conversations_arch_upd ON sa_conversations(archived, updated);
      CREATE INDEX IF NOT EXISTS idx_sa_conversations_parent ON sa_conversations(parent_conversation_id);
      CREATE TABLE IF NOT EXISTS sa_task_templates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        prompt TEXT NOT NULL,
        role_id TEXT,
        autopilot_mode INTEGER NOT NULL DEFAULT 0,
        tags_json TEXT NOT NULL DEFAULT '[]',
        created TEXT NOT NULL,
        updated TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sa_project_memory (
        id TEXT PRIMARY KEY,
        project_root TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'conventions',
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        pinned INTEGER NOT NULL DEFAULT 0,
        created TEXT NOT NULL,
        updated TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sa_project_memory_root
        ON sa_project_memory(project_root, enabled, pinned);
      CREATE TABLE IF NOT EXISTS sa_scheduled_tasks (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        project_root TEXT NOT NULL,
        cron_expr TEXT NOT NULL,
        prompt TEXT NOT NULL,
        role_id TEXT,
        autopilot_mode INTEGER NOT NULL DEFAULT 1,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_run_at TEXT,
        last_run_status TEXT,
        last_run_id TEXT,
        last_error TEXT,
        next_run_at TEXT,
        created TEXT NOT NULL,
        updated TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sa_scheduled_tasks_enabled
        ON sa_scheduled_tasks(enabled, project_root);
    `);
  }

  #migrateDuplicateParentRunsAndCreateIndex() {
    this.transaction(() => {
      const hasUniqueIdx = Boolean(
        this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_sa_runs_parent_run_unique'").get(),
      );
      this.db.prepare("UPDATE sa_runs SET parent_run_id = NULL WHERE parent_run_id IS NOT NULL AND TRIM(parent_run_id) = ''").run();
      if (!hasUniqueIdx) {
        this.db
          .prepare('UPDATE sa_runs SET parent_run_id = TRIM(parent_run_id) WHERE parent_run_id IS NOT NULL AND parent_run_id != TRIM(parent_run_id)')
          .run();
      }

      const duplicateParents = this.db.prepare(`
        SELECT parent_run_id, COUNT(*) AS dup_count
        FROM sa_runs
        WHERE parent_run_id IS NOT NULL
        GROUP BY parent_run_id
        HAVING COUNT(*) > 1
        ORDER BY parent_run_id ASC
      `).all();

      if (duplicateParents.length > 0) {
        const nowIso = new Date().toISOString();
        const selectChildren = this.db.prepare(`
          SELECT id, work_id, conversation, status, delivery_round, goal, created, updated, rowid
          FROM sa_runs
          WHERE parent_run_id = ?
          ORDER BY created ASC, rowid ASC, id ASC
        `);
        const selectParentRun = this.db.prepare('SELECT id, work_id, conversation FROM sa_runs WHERE id = ?');
        const selectDelivery = this.db.prepare(`
          SELECT id, work_id, run_id, conversation_id, round_no, acceptance_status, followup_run_id
          FROM sa_deliveries
          WHERE run_id = ?
        `);
        const detachParent = this.db.prepare('UPDATE sa_runs SET parent_run_id = NULL WHERE id = ?');
        const insertAudit = this.db.prepare(`
          INSERT OR IGNORE INTO sa_legacy_followup_audit(
            id, original_parent_run_id, run_id, work_id, conversation_id,
            delivery_id, delivery_acceptance_status, delivery_followup_run_id,
            canonical_run_id, resolution, reason, sibling_run_ids_json, migrated_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
        `);
        const repairConvLatest = this.db.prepare('UPDATE sa_conversations SET latest_run_id = ? WHERE latest_run_id = ?');

        const resolveAuditScope = (dup, parentRow, delivery, parentRunId) => {
          const nonEmpty = val => (typeof val === 'string' && val.trim() ? val.trim() : null);
          return {
            workId: nonEmpty(dup.work_id) || nonEmpty(parentRow?.work_id) || nonEmpty(delivery?.work_id) || parentRunId,
            conversationId: nonEmpty(dup.conversation) || nonEmpty(parentRow?.conversation) || nonEmpty(delivery?.conversation_id) || null,
          };
        };

        for (const group of duplicateParents) {
          const parentRunId = group.parent_run_id;
          const children = selectChildren.all(parentRunId);
          if (children.length <= 1) continue;

          const parentRow = selectParentRun.get(parentRunId) || null;
          const delivery = selectDelivery.get(parentRunId) || null;
          const siblingRunIds = children.map(c => c.id);
          const siblingRunIdsJson = JSON.stringify(siblingRunIds);
          const trimmedFollowup = typeof delivery?.followup_run_id === 'string' && delivery.followup_run_id.trim()
            ? delivery.followup_run_id.trim()
            : null;
          const resolvedByFollowup = Boolean(trimmedFollowup && siblingRunIds.includes(trimmedFollowup));
          const canonicalRunId = resolvedByFollowup ? trimmedFollowup : null;
          const resolution = resolvedByFollowup ? 'resolved_by_delivery_followup' : 'unresolved_ambiguous';
          const reason = resolvedByFollowup
            ? 'non_canonical_duplicate_detached'
            : (!delivery
                ? 'missing_delivery'
                : (!trimmedFollowup ? 'missing_delivery_followup_run_id' : 'delivery_followup_mismatch'));

          for (const dup of children) {
            if (resolvedByFollowup && dup.id === canonicalRunId) continue;
            detachParent.run(dup.id);
            const scope = resolveAuditScope(dup, parentRow, delivery, parentRunId);
            insertAudit.run(
              randomUUID(),
              parentRunId,
              dup.id,
              scope.workId,
              scope.conversationId,
              delivery?.id ?? null,
              delivery?.acceptance_status ?? null,
              trimmedFollowup,
              canonicalRunId,
              resolution,
              reason,
              siblingRunIdsJson,
              nowIso,
            );
            if (resolvedByFollowup) {
              repairConvLatest.run(canonicalRunId, dup.id);
            }
          }
        }
      }

      this.db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_sa_runs_parent_run_unique
          ON sa_runs(parent_run_id)
          WHERE parent_run_id IS NOT NULL;
      `);
    });
  }

  #migrateConversations() {
    const nowIso = new Date().toISOString();
    const upsert = this.db.prepare(`
      INSERT OR IGNORE INTO sa_conversations(id, title, project_root, latest_run_id, archived, created, updated)
      VALUES(?,?,?,?,0,?,?)
    `);
    const reqs = this.db.prepare('SELECT conversation, goal, run, created FROM sa_requests ORDER BY rowid ASC').all();
    for (const r of reqs) {
      if (!r.conversation) continue;
      const runRow = r.run ? this.db.prepare('SELECT project_root FROM sa_runs WHERE id=?').get(r.run) : null;
      const ts = r.created || nowIso;
      upsert.run(r.conversation, String(r.goal || '未命名对话').slice(0, 120), runRow?.project_root ?? null, r.run ?? null, ts, ts);
      if (r.run) {
        this.db.prepare('UPDATE sa_conversations SET latest_run_id=? WHERE id=? AND latest_run_id IS NULL').run(r.run, r.conversation);
      }
    }
    const msgs = this.db.prepare(`
      SELECT conversation_id, content, run_id, created
      FROM sa_messages
      WHERE role='user'
      ORDER BY rowid ASC
    `).all();
    for (const m of msgs) {
      if (!m.conversation_id) continue;
      const ts = m.created || nowIso;
      upsert.run(m.conversation_id, String(m.content || '新对话').slice(0, 120), null, m.run_id ?? null, ts, ts);
    }
  }

  /**
   * Backfill parent_conversation_id / fork_from_message_id on existing databases created before
   * explicit lineage columns existed, using the latest copied message's metadata.forkedFrom.
   */
  #migrateConversationLineage() {
    const existingIds = new Set(this.db.prepare('SELECT id FROM sa_conversations').all().map(r => r.id));
    const missing = this.db.prepare('SELECT id FROM sa_conversations WHERE parent_conversation_id IS NULL').all();
    if (!missing.length) return;
    const msgStmt = this.db.prepare('SELECT metadata_json FROM sa_messages WHERE conversation_id=? ORDER BY rowid DESC');
    const updateStmt = this.db.prepare('UPDATE sa_conversations SET parent_conversation_id=?, fork_from_message_id=? WHERE id=?');
    this.transaction(() => {
      for (const conv of missing) {
        const rows = msgStmt.all(conv.id);
        for (const r of rows) {
          let meta;
          try { meta = JSON.parse(r.metadata_json || '{}'); } catch { meta = null; }
          const parentId = meta?.forkedFrom?.conversationId;
          if (typeof parentId === 'string' && parentId && parentId !== conv.id && existingIds.has(parentId)) {
            const msgId = typeof meta.forkedFrom.messageId === 'string' && meta.forkedFrom.messageId
              ? meta.forkedFrom.messageId
              : null;
            updateStmt.run(parentId, msgId, conv.id);
            break;
          }
        }
      }
    });
  }

  /**
   * Built-in roles are reconciled by id on every boot: missing ones are inserted (so roles added
   * in later releases reach existing databases), existing rows keep user edits, and soft-deleted
   * built-ins stay deleted. Legacy rows without config get the built-in capabilities.
   */
  #seedDefaultRoles() {
    const insert = this.db.prepare(`
      INSERT OR IGNORE INTO sa_roles(id,name,description,profile_id,instructions,mode,config_json,enabled,builtin,sort_order)
      VALUES(?,?,?,?,?,?,?,1,1,?)
    `);
    const markBuiltin = this.db.prepare('UPDATE sa_roles SET builtin=1 WHERE id=? AND builtin=0');
    const fillConfig = this.db.prepare("UPDATE sa_roles SET config_json=? WHERE id=? AND config_json='{}'");
    this.transaction(() => {
      DEFAULT_ROLES.forEach((role, index) => {
        const configJson = JSON.stringify(normalizeRoleConfig(role.config));
        insert.run(role.id, role.name, role.description, role.profileId, role.instructions, role.mode, configJson, index);
        markBuiltin.run(role.id);
        fillConfig.run(configJson, role.id);
      });
    });
  }

  #reconcileOnBoot() {
    this.transaction(() => {
      const nowIso = new Date().toISOString();
      const interruptedConvs = new Set();
      const planningReqs = this.db
        .prepare("SELECT conversation FROM sa_requests WHERE state='PLANNING'")
        .all();
      for (const r of planningReqs) {
        if (r.conversation) interruptedConvs.add(r.conversation);
      }

      this.db.prepare("UPDATE sa_requests SET state='INTERRUPTED' WHERE state='PLANNING'").run();
      const inFlight = this.db
        .prepare("SELECT id,task FROM sa_attempts WHERE state IN ('RUNNING','CANCEL_REQUESTED','WAITING_AGENT')")
        .all();
      for (const row of inFlight) {
        const convRow = this.db
          .prepare('SELECT r.conversation AS conversation FROM sa_tasks t JOIN sa_runs r ON r.id=t.run WHERE t.id=?')
          .get(row.task);
        if (convRow?.conversation) interruptedConvs.add(convRow.conversation);
        this.finish(row.task, row.id, 'INTERRUPTED', '应用中断，请核查执行结果后再决定是否重试。');
      }

      for (const convId of interruptedConvs) {
        const queuedCount = this.db
          .prepare("SELECT count(*) AS n FROM sa_queued_messages WHERE conversation_id=? AND status='queued'")
          .get(convId)?.n || 0;
        if (queuedCount > 0) {
          this.db.prepare(`
            INSERT INTO sa_conversation_queue_state(conversation_id, paused, pause_reason, pause_detail, updated)
            VALUES(?, 1, 'interrupted', ?, ?)
            ON CONFLICT(conversation_id) DO UPDATE SET
              paused=1,
              pause_reason='interrupted',
              pause_detail=excluded.pause_detail,
              updated=excluded.updated
          `).run(
            convId,
            '上次运行因应用中断未完成，排队消息已保留；请核查后手动恢复队列。',
            nowIso,
          );
        }
      }

      this.db.prepare(`
        UPDATE sa_steers
        SET delivery_status='cancelled',
            delivery_detail='应用重启导致原运行中断，未投递的引导已终止。',
            updated=?
        WHERE delivery_status='queued_for_checkpoint' AND applied_at IS NULL
      `).run(nowIso);

      this.db.prepare(`
        UPDATE sa_steers
        SET delivery_status='unknown',
            delivery_detail='应用在引导投递中断开，投递结果未知；请确认后再决定是否重试，不会自动重复执行。',
            updated=?
        WHERE delivery_status='delivering'
      `).run(nowIso);

      const promotingRows = this.db.prepare(`
        SELECT id, conversation_id, position FROM sa_queued_messages WHERE status='promoting'
      `).all();
      const settledSteerStmt = this.db.prepare(`
        SELECT 1 FROM sa_steers
        WHERE source_queue_item_id=?
          AND delivery_status IN ('delivered_live', 'applied', 'queued_for_checkpoint', 'delivering', 'unknown')
        LIMIT 1
      `);
      const promoteCommitStmt = this.db.prepare("UPDATE sa_queued_messages SET status='promoted', updated=? WHERE id=?");
      const promoteRestoreStmt = this.db.prepare("UPDATE sa_queued_messages SET status='queued', updated=? WHERE id=?");
      const restoredConvIds = new Set();
      for (const pRow of promotingRows) {
        if (settledSteerStmt.get(pRow.id)) {
          promoteCommitStmt.run(nowIso, pRow.id);
        } else {
          promoteRestoreStmt.run(nowIso, pRow.id);
          restoredConvIds.add(pRow.conversation_id);
        }
      }
      for (const convId of restoredConvIds) {
        this.#reindexQueuedMessages(convId);
        this.db.prepare(`
          INSERT INTO sa_conversation_queue_state(conversation_id, paused, pause_reason, pause_detail, updated)
          VALUES(?, 1, 'interrupted', ?, ?)
          ON CONFLICT(conversation_id) DO UPDATE SET
            paused=1,
            pause_reason='interrupted',
            pause_detail=excluded.pause_detail,
            updated=excluded.updated
        `).run(
          convId,
          '上次应用中断前转引导未完成，已恢复到原队列并暂停；请确认后手动恢复或重试。',
          nowIso,
        );
      }

      this.db.prepare(`
        UPDATE sa_workflow_sessions
        SET paused = 1,
            pause_reason = ?,
            owner_role = 'user',
            owner_label = '已暂停 · 应用中断',
            next_step = '核查当前轮次记录后点击「继续流程」或「重试验收」',
            updated = ?
        WHERE phase IN ('developing', 'handoff_ready', 'verifying', 'reworking')
          AND paused = 0
      `).run(
        '应用重启导致流程中断，已保留当前轮次进度；核查后可点击「继续流程」或「重试验收」。',
        nowIso,
      );
    });
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  #emit(evt) {
    for (const listener of this.listeners) {
      try { listener(evt); } catch {}
    }
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  #roleRowToObject(r) {
    let config;
    try {
      config = normalizeRoleConfig(JSON.parse(r.config_json || '{}'));
    } catch {
      config = normalizeRoleConfig({});
    }
    return {
      id: r.id,
      name: r.name,
      description: r.description,
      profileId: r.profile_id,
      instructions: r.instructions,
      mode: r.mode,
      config,
      builtin: r.builtin === 1,
      enabled: r.enabled === 1,
    };
  }

  /**
   * Enabled roles in display order. Pass `{ includeDisabled: true }` to also return soft-deleted
   * roles (needed to resolve historical tasks that still reference them).
   */
  listRoles({ includeDisabled = false } = {}) {
    const where = includeDisabled ? '' : 'WHERE enabled=1';
    return this.db
      .prepare(`SELECT id,name,description,profile_id,instructions,mode,config_json,enabled,builtin FROM sa_roles ${where} ORDER BY sort_order, rowid`)
      .all()
      .map(r => this.#roleRowToObject(r));
  }

  getRole(id, { includeDisabled = false } = {}) {
    const row = this.db
      .prepare('SELECT id,name,description,profile_id,instructions,mode,config_json,enabled,builtin FROM sa_roles WHERE id=?')
      .get(String(id ?? ''));
    if (!row || (!includeDisabled && row.enabled !== 1)) return null;
    return this.#roleRowToObject(row);
  }

  /**
   * Freeze the role's effective settings into the task spec at creation time (P2 role snapshot).
   * Callers may pass an explicit `roleSnapshot` (e.g. tests / imports); it is kept as-is.
   */
  #withRoleSnapshot(spec) {
    if (!spec?.roleId || spec.roleSnapshot !== undefined) return spec;
    const role = this.getRole(spec.roleId, { includeDisabled: true });
    return role ? { ...spec, roleSnapshot: buildRoleSnapshot(role) } : spec;
  }

  /** Export enabled roles (optionally only `ids`) as a portable template document. */
  exportRoles(ids = null) {
    const wanted = Array.isArray(ids) && ids.length ? new Set(ids) : null;
    const roles = this.listRoles().filter(r => !wanted || wanted.has(r.id));
    if (!roles.length) throw this.#roleError('ROLE_NOT_FOUND');
    return buildRoleExport(roles);
  }

  /**
   * Import a role template document atomically. Existing enabled ids are replaced when
   * `overwrite` is true, otherwise skipped; soft-deleted ids are revived. Any validation error
   * rolls back the whole import. `dryRun` runs the exact same path and always rolls back,
   * so previews match the real outcome.
   */
  importRoles(input, { overwrite = false, dryRun = false } = {}) {
    const doc = parseRoleExport(input);
    const summary = { created: [], replaced: [], revived: [], skipped: [] };
    const DRY_RUN = Symbol('dry-run');
    let failedRole = null;
    try {
      this.transaction(() => {
        for (const role of doc.roles) {
          failedRole = role;
          const existing = this.getRole(role.id, { includeDisabled: true });
          // Fields the template omits keep their local values (see RoleTemplateSchema).
          const provided = Object.fromEntries(Object.entries(role).filter(([, v]) => v !== undefined));
          const merged = existing
            ? { ...existing, ...provided }
            : { description: '', instructions: '', mode: 'read-only', config: {}, ...provided };
          if (existing?.enabled) {
            if (!overwrite) { summary.skipped.push(role.id); continue; }
            this.saveRole(merged);
            summary.replaced.push(role.id);
          } else {
            this.saveRole(merged);
            this.db.prepare('UPDATE sa_roles SET enabled=1, updated=CURRENT_TIMESTAMP WHERE id=?').run(role.id);
            (existing ? summary.revived : summary.created).push(role.id);
          }
        }
        failedRole = null;
        if (dryRun) throw DRY_RUN;
      });
    } catch (err) {
      if (err !== DRY_RUN) {
        if (failedRole && err?.code) {
          err.roleId = failedRole.id;
          err.roleName = failedRole.name;
        }
        throw err;
      }
    }
    return { ...summary, total: doc.roles.length, roles: doc.roles, dryRun };
  }

  #roleError(code) {
    const err = new Error(code);
    err.code = code;
    return err;
  }

  /**
   * Upsert a role. Omitting `config` keeps the stored config (backwards compatible with callers
   * that only know the legacy fields). Does not change enabled/builtin flags.
   */
  saveRole(role) {
    if (!role || typeof role.id !== 'string' || !ROLE_ID_PATTERN.test(role.id)) {
      throw this.#roleError('INVALID_ROLE_ID');
    }
    const name = typeof role.name === 'string' ? role.name.trim().slice(0, 64) : '';
    // Names are used as @mention tokens, so they must not contain whitespace or '@'.
    if (!name || /[\s@]/.test(name)) throw this.#roleError('INVALID_ROLE_NAME');
    if (typeof role.profileId !== 'string' || !role.profileId.trim()) throw this.#roleError('INVALID_PROFILE_ID');
    const mode = role.mode === 'workspace-write' ? 'workspace-write' : 'read-only';
    const duplicateName = this.db
      .prepare('SELECT id FROM sa_roles WHERE enabled=1 AND name=? AND id<>?')
      .get(name, role.id);
    if (duplicateName) throw this.#roleError('ROLE_NAME_TAKEN');

    const existing = this.db.prepare('SELECT config_json FROM sa_roles WHERE id=?').get(role.id);
    const configJson = role.config !== undefined
      ? JSON.stringify(normalizeRoleConfig(role.config))
      : (existing?.config_json ?? JSON.stringify(normalizeRoleConfig({})));
    const nextOrder = this.db.prepare('SELECT COALESCE(MAX(sort_order), -1) + 1 AS n FROM sa_roles').get().n;

    this.db.prepare(`
      INSERT INTO sa_roles(id,name,description,profile_id,instructions,mode,config_json,sort_order,updated)
      VALUES(?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP)
      ON CONFLICT(id) DO UPDATE SET
        name=excluded.name,
        description=excluded.description,
        profile_id=excluded.profile_id,
        instructions=excluded.instructions,
        mode=excluded.mode,
        config_json=excluded.config_json,
        updated=CURRENT_TIMESTAMP
    `).run(
      role.id,
      name,
      String(role.description ?? '').trim().slice(0, 400),
      role.profileId.trim(),
      String(role.instructions ?? '').trim().slice(0, 4000),
      mode,
      configJson,
      nextOrder,
    );
    return this.listRoles();
  }

  /** Create a new role. Re-creating a soft-deleted id revives and overwrites it. */
  createRole(role) {
    return this.transaction(() => {
      const existing = this.db.prepare('SELECT enabled FROM sa_roles WHERE id=?').get(String(role?.id ?? ''));
      if (existing?.enabled === 1) throw this.#roleError('ROLE_ID_TAKEN');
      this.saveRole({ ...role, config: role?.config ?? {} });
      this.db.prepare('UPDATE sa_roles SET enabled=1, updated=CURRENT_TIMESTAMP WHERE id=?').run(role.id);
      return this.listRoles();
    });
  }

  /**
   * Soft-delete: historical tasks keep their roleId/roleName, but the role disappears from
   * @mentions and planning catalogs. Explicit @mentions of it then fail (no silent substitution).
   */
  deleteRole(id) {
    const res = this.db
      .prepare('UPDATE sa_roles SET enabled=0, updated=CURRENT_TIMESTAMP WHERE id=? AND enabled=1')
      .run(String(id ?? ''));
    if (!res.changes) throw this.#roleError('ROLE_NOT_FOUND');
    return this.listRoles();
  }

  /** Restore a built-in role's name/description/instructions/mode/config (keeps its Agent binding). */
  resetRole(id) {
    const def = DEFAULT_ROLES.find(r => r.id === id);
    if (!def) throw this.#roleError('ROLE_NOT_BUILTIN');
    return this.transaction(() => {
      const clash = this.db.prepare('SELECT id FROM sa_roles WHERE enabled=1 AND name=? AND id<>?').get(def.name, def.id);
      if (clash) throw this.#roleError('ROLE_NAME_TAKEN');
      const res = this.db.prepare(`
        UPDATE sa_roles
        SET name=?, description=?, instructions=?, mode=?, config_json=?, enabled=1, builtin=1, updated=CURRENT_TIMESTAMP
        WHERE id=?
      `).run(def.name, def.description, def.instructions, def.mode, JSON.stringify(normalizeRoleConfig(def.config)), def.id);
      if (!res.changes) {
        this.db.prepare(`
          INSERT INTO sa_roles(id,name,description,profile_id,instructions,mode,config_json,enabled,builtin,sort_order)
          VALUES(?,?,?,?,?,?,?,1,1,?)
        `).run(def.id, def.name, def.description, def.profileId, def.instructions, def.mode,
          JSON.stringify(normalizeRoleConfig(def.config)), DEFAULT_ROLES.indexOf(def));
      }
      return this.listRoles();
    });
  }

  event(taskId, attemptId, type, payload, extra = {}) {
    const taskRow = this.db.prepare('SELECT run, spec FROM sa_tasks WHERE id=?').get(taskId);
    const runId = extra.runId ?? taskRow?.run ?? null;
    const spec = taskRow ? JSON.parse(taskRow.spec) : null;
    const agentId = extra.agentId ?? spec?.agentId ?? null;
    const eventId = randomUUID();
    const safePayload = redactSecrets(payload ?? {});
    const timestamp = new Date().toISOString();
    const info = this.db.prepare(
      'INSERT INTO sa_events(event_id,run_id,task,attempt,agent_id,type,payload,created) VALUES(?,?,?,?,?,?,?,?)'
    ).run(eventId, runId, taskId, attemptId ?? null, agentId, type, JSON.stringify(safePayload), timestamp);

    const runtimeEvent = {
      schemaVersion: 1,
      eventId,
      runId,
      taskId,
      attemptId: attemptId ?? undefined,
      agentId: agentId ?? undefined,
      seq: Number(info.lastInsertRowid),
      type,
      timestamp,
      payload: safePayload,
    };
    if (Array.isArray(extra.eventBuffer)) {
      extra.eventBuffer.push(runtimeEvent);
    } else {
      this.#emit(runtimeEvent);
    }
    return runtimeEvent;
  }

  replayEvents(runId, afterSeq = 0, limit = 200) {
    const safeLimit = Math.min(Math.max(1, Number(limit) || 200), 1000);
    const safeAfter = Math.max(0, Number(afterSeq) || 0);
    const rows = runId
      ? this.db.prepare('SELECT * FROM sa_events WHERE run_id=? AND seq>? ORDER BY seq ASC LIMIT ?').all(runId, safeAfter, safeLimit)
      : this.db.prepare('SELECT * FROM sa_events WHERE seq>? ORDER BY seq ASC LIMIT ?').all(safeAfter, safeLimit);
    const events = rows.map(row => ({
      schemaVersion: 1,
      eventId: row.event_id || `legacy-${row.seq}`,
      runId: row.run_id,
      taskId: row.task,
      attemptId: row.attempt ?? undefined,
      agentId: row.agent_id ?? undefined,
      seq: row.seq,
      type: row.type,
      timestamp: row.created,
      payload: JSON.parse(row.payload),
    }));
    const cursor = events.length ? events[events.length - 1].seq : safeAfter;
    return { events, cursor };
  }

  reserve(request, conversation, goal, team) {
    if (![request, conversation].every(id => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id))) {
      throw new Error('Invalid request ID');
    }
    const owners = JSON.stringify([...team].sort());
    const previous = this.db.prepare('SELECT * FROM sa_requests WHERE request=?').get(request);
    if (previous) {
      if (previous.goal !== goal || previous.team !== owners || previous.conversation !== conversation) {
        throw new Error('Request inputs changed');
      }
      if (!previous.run) throw new Error(previous.state);
      return this.tasks(previous.run);
    }
    this.db.prepare("INSERT INTO sa_requests(request,conversation,goal,team,state) VALUES(?,?,?,?,'PLANNING')")
      .run(request, conversation, goal, owners);
    return null;
  }

  #insertRunWithPlan(goal, plan, request, meta = {}, eventBuffer = null) {
    if (!Array.isArray(plan) || plan.length === 0) {
      throw new Error('EMPTY_PLAN');
    }
    if (plan.length > this.policy.maxTasksPerRun) {
      const err = new Error(`Plan exceeds maxTasksPerRun (${this.policy.maxTasksPerRun})`);
      err.code = 'BUDGET_TASKS_EXCEEDED';
      throw err;
    }
    for (const spec of plan) {
      const depth = spec.depth ?? 1;
      if (depth > this.policy.maxDelegationDepth) {
        const err = new Error(`Delegation depth ${depth} exceeds maxDelegationDepth (${this.policy.maxDelegationDepth})`);
        err.code = 'DELEGATION_DEPTH_EXCEEDED';
        throw err;
      }
    }
    const safeGoal = redactSecrets(goal);
    const run = randomUUID();
    const workId = (typeof meta.workId === 'string' && meta.workId.trim()) ? meta.workId.trim() : run;
    const parentRunId = (typeof meta.parentRunId === 'string' && meta.parentRunId.trim()) ? meta.parentRunId.trim() : null;
    const deliveryRound = Number.isInteger(meta.deliveryRound) && meta.deliveryRound > 0 ? meta.deliveryRound : 1;
    const workflowMode = (typeof meta.workflowMode === 'string' && meta.workflowMode.trim()) ? meta.workflowMode.trim() : null;
    this.db.prepare(
      'INSERT INTO sa_runs(id,goal,conversation,mentions_json,status,budget_json,project_root,work_id,parent_run_id,delivery_round,workflow_mode) VALUES(?,?,?,?,?,?,?,?,?,?,?)'
    ).run(
      run,
      safeGoal,
      meta.conversation ?? null,
      JSON.stringify(meta.mentions ?? []),
      'ACTIVE',
      JSON.stringify(meta.budget ?? this.policy),
      meta.projectRoot ?? null,
      workId,
      parentRunId,
      deliveryRound,
      workflowMode,
    );
    if (request) {
      this.db.prepare("UPDATE sa_requests SET state='PLANNED',run=? WHERE request=?").run(run, request);
    }

    const keyToTaskId = new Map();
    const created = plan.map(spec => {
      const taskId = randomUUID();
      keyToTaskId.set(spec.id, taskId);
      const safeSpec = redactSecrets({
        ...this.#withRoleSnapshot(spec),
        kind: spec.kind || 'execute',
        roleId: spec.roleId ?? null,
        depth: spec.depth ?? 1,
      });
      const initialState = spec.state || (spec.dependsOn?.length ? 'BLOCKED' : 'READY');
      const maxRetries = spec.maxRetries ?? this.policy.maxRetriesPerTask;
      this.db.prepare(`
        INSERT INTO sa_tasks(id,run,plan_key,spec,state,acceptance_state,parent_id,role_id,kind,depth,max_retries,version)
        VALUES(?,?,?,?,?,'pending',?,?,?,?,?,1)
      `).run(
        taskId, run, spec.id, JSON.stringify(safeSpec), initialState,
        spec.parentId ?? null, spec.roleId ?? null, safeSpec.kind, safeSpec.depth, maxRetries,
      );
      return { taskId, spec: safeSpec, state: initialState };
    });

    const depStmt = this.db.prepare('INSERT OR IGNORE INTO sa_task_dependencies(task_id,depends_on_task_id) VALUES(?,?)');
    for (const item of created) {
      for (const depKey of item.spec.dependsOn ?? []) {
        const depTaskId = keyToTaskId.get(depKey);
        if (depTaskId) depStmt.run(item.taskId, depTaskId);
      }
      this.event(item.taskId, null, 'task.created', {
        state: item.state,
        planKey: item.spec.id,
        agentId: item.spec.agentId,
        roleId: item.spec.roleId,
        kind: item.spec.kind,
      }, { runId: run, agentId: item.spec.agentId, eventBuffer });
    }

    if (meta.conversation) {
      this.upsertConversation({
        id: meta.conversation,
        title: safeGoal,
        projectRoot: meta.projectRoot ?? null,
        latestRunId: run,
      });
      if (meta.skipUserMessage && typeof meta.userMessageId === 'string' && meta.userMessageId) {
        this.db.prepare('UPDATE sa_messages SET run_id=?, metadata_json=? WHERE id=?')
          .run(run, JSON.stringify({ kind: 'initial_goal' }), meta.userMessageId);
      } else if (!meta.skipUserMessage) {
        this.addMessage({
          conversationId: meta.conversation,
          runId: run,
          role: 'user',
          content: safeGoal,
          mentions: meta.mentions ?? [],
          metadata: { kind: 'initial_goal' },
        }, { eventBuffer });
      }
      const summaryLines = created.map(c => `- [${c.spec.id}] ${c.spec.roleName ? `@${c.spec.roleName} (${c.spec.agent || c.spec.agentId})` : (c.spec.agent || c.spec.agentId || 'Agent')}: ${c.spec.objective}`).join('\n');
      if (!meta.skipPlanMessage) {
        this.addMessage({
          conversationId: meta.conversation,
          runId: run,
          role: 'assistant',
          content: `已拆解为 ${created.length} 个子任务：\n${summaryLines}`,
          metadata: { kind: 'plan_created', taskCount: created.length },
        }, { eventBuffer });
      }
    }

    return {
      runId: run,
      workId,
      parentRunId,
      deliveryRound,
      tasks: created.map(item => this.get(item.taskId)),
    };
  }

  record(goal, plan, request, meta = {}) {
    return this.transaction(() => this.#insertRunWithPlan(goal, plan, request, meta).tasks);
  }

  upsertConversation({ id, title, projectRoot = null, latestRunId = null, overwriteTitle = false }) {
    if (!id || typeof id !== 'string') throw new Error('INVALID_CONVERSATION_ID');
    const nowIso = new Date().toISOString();
    const cleanTitle = redactSecrets(String(title || '新对话').trim().replace(/\s+/g, ' ').slice(0, 120)) || '新对话';
    const existing = this.db.prepare('SELECT * FROM sa_conversations WHERE id=?').get(id);
    if (!existing) {
      this.db.prepare(`
        INSERT INTO sa_conversations(id, title, project_root, latest_run_id, archived, manual_title, created, updated)
        VALUES(?,?,?,?,0,0,?,?)
      `).run(id, cleanTitle, projectRoot, latestRunId, nowIso, nowIso);
    } else {
      const keepManual = existing.manual_title === 1 && !overwriteTitle;
      const nextTitle = keepManual ? existing.title : (overwriteTitle ? cleanTitle : existing.title);
      this.db.prepare(`
        UPDATE sa_conversations
        SET title=?, project_root=?, latest_run_id=?, updated=?
        WHERE id=?
      `).run(
        nextTitle,
        projectRoot ?? existing.project_root,
        latestRunId ?? existing.latest_run_id,
        nowIso,
        id,
      );
    }
    return this.db.prepare('SELECT * FROM sa_conversations WHERE id=?').get(id);
  }

  getConversationModes(id) {
    if (!id || typeof id !== 'string') {
      return { runtimeMode: null, interactionMode: null, autopilotMode: null };
    }
    const row = this.db.prepare('SELECT runtime_mode, interaction_mode, autopilot_mode FROM sa_conversations WHERE id=?').get(id);
    return {
      runtimeMode: row?.runtime_mode && RUNTIME_MODES.includes(row.runtime_mode) ? row.runtime_mode : null,
      interactionMode: row?.interaction_mode && INTERACTION_MODES.includes(row.interaction_mode) ? row.interaction_mode : null,
      autopilotMode: row?.autopilot_mode === 1 ? true : (row?.autopilot_mode === 0 ? false : null),
    };
  }

  setConversationModes(id, { runtimeMode, interactionMode, autopilotMode } = {}) {
    if (!id || typeof id !== 'string') throw new Error('INVALID_CONVERSATION_ID');
    const nowIso = new Date().toISOString();
    let existing = this.db.prepare('SELECT * FROM sa_conversations WHERE id=?').get(id);
    if (!existing) {
      this.db.prepare(`
        INSERT INTO sa_conversations(id, title, project_root, latest_run_id, archived, manual_title, created, updated)
        VALUES(?,?,NULL,NULL,0,0,?,?)
      `).run(id, '新对话', nowIso, nowIso);
      existing = this.db.prepare('SELECT * FROM sa_conversations WHERE id=?').get(id);
    }

    let nextRuntime = existing?.runtime_mode ?? null;
    if (runtimeMode !== undefined) {
      if (runtimeMode === null || runtimeMode === '') {
        nextRuntime = null;
      } else if (typeof runtimeMode === 'string' && RUNTIME_MODES.includes(runtimeMode.trim())) {
        nextRuntime = runtimeMode.trim();
      } else {
        throw new Error(`INVALID_RUNTIME_MODE: ${String(runtimeMode)}`);
      }
    }

    let nextInteraction = existing?.interaction_mode ?? null;
    if (interactionMode !== undefined) {
      if (interactionMode === null || interactionMode === '') {
        nextInteraction = null;
      } else if (typeof interactionMode === 'string' && INTERACTION_MODES.includes(interactionMode.trim())) {
        nextInteraction = interactionMode.trim();
      } else {
        throw new Error(`INVALID_INTERACTION_MODE: ${String(interactionMode)}`);
      }
    }

    let nextAutopilotDb = existing?.autopilot_mode ?? null;
    if (autopilotMode !== undefined) {
      if (autopilotMode === null || autopilotMode === '') {
        nextAutopilotDb = null;
      } else if (typeof autopilotMode === 'boolean') {
        nextAutopilotDb = autopilotMode ? 1 : 0;
      } else {
        throw new Error(`INVALID_AUTOPILOT_MODE: ${String(autopilotMode)}`);
      }
    }
    const nextAutopilot = nextAutopilotDb === 1 ? true : (nextAutopilotDb === 0 ? false : null);

    this.db.prepare('UPDATE sa_conversations SET runtime_mode=?, interaction_mode=?, autopilot_mode=?, updated=? WHERE id=?')
      .run(nextRuntime, nextInteraction, nextAutopilotDb, nowIso, id);

    this.#emit({
      schemaVersion: 1,
      eventId: randomUUID(),
      type: 'conversation.updated',
      conversationId: id,
      timestamp: nowIso,
      payload: { runtimeMode: nextRuntime, interactionMode: nextInteraction, autopilotMode: nextAutopilot },
    });
    return { conversationId: id, runtimeMode: nextRuntime, interactionMode: nextInteraction, autopilotMode: nextAutopilot };
  }

  getConversationProjectRoot(id) {
    if (!id || typeof id !== 'string') return null;
    const row = this.db.prepare('SELECT project_root FROM sa_conversations WHERE id=?').get(id);
    return typeof row?.project_root === 'string' && row.project_root.trim() ? row.project_root.trim() : null;
  }

  setConversationProjectRoot(id, projectRoot) {
    if (!id || typeof id !== 'string') throw new Error('INVALID_CONVERSATION_ID');
    const cleanRoot = typeof projectRoot === 'string' && projectRoot.trim()
      ? path.resolve(projectRoot.trim())
      : null;
    const nowIso = new Date().toISOString();
    const existing = this.db.prepare('SELECT id FROM sa_conversations WHERE id=?').get(id);
    if (!existing) {
      this.db.prepare(`
        INSERT INTO sa_conversations(id, title, project_root, latest_run_id, archived, manual_title, created, updated)
        VALUES(?,?,?,NULL,0,0,?,?)
      `).run(id, '新对话', cleanRoot, nowIso, nowIso);
    } else {
      this.db.prepare('UPDATE sa_conversations SET project_root=?, updated=? WHERE id=?')
        .run(cleanRoot, nowIso, id);
    }
    this.#emit({
      schemaVersion: 1,
      eventId: randomUUID(),
      type: 'conversation.updated',
      conversationId: id,
      timestamp: nowIso,
      payload: { projectRoot: cleanRoot },
    });
    return { conversationId: id, projectRoot: cleanRoot };
  }

  listConversationIdsByProjectRoot(projectRoots = []) {
    const variants = [...new Set(
      (Array.isArray(projectRoots) ? projectRoots : [projectRoots])
        .filter(p => typeof p === 'string' && p.trim())
        .map(p => p.trim()),
    )];
    if (!variants.length) return [];
    const placeholders = variants.map(() => '?').join(',');
    const rows = this.db.prepare(`
      SELECT DISTINCT id FROM (
        SELECT id FROM sa_conversations WHERE archived = 0 AND project_root IN (${placeholders})
        UNION
        SELECT c.id FROM sa_conversations c
        JOIN sa_runs r ON r.id = c.latest_run_id
        WHERE c.archived = 0 AND c.project_root IS NULL AND r.project_root IN (${placeholders})
      )
    `).all(...variants, ...variants);
    return rows.map(r => r.id).filter(Boolean);
  }

  relocateProjectRoot(oldRoots, newRoot) {
    if (typeof newRoot !== 'string' || !newRoot.trim()) throw new Error('INVALID_PROJECT_ROOT');
    const cleanNew = normalizeProjectRootPath(newRoot.trim());
    const variants = [...new Set(
      (Array.isArray(oldRoots) ? oldRoots : [oldRoots])
        .filter(p => typeof p === 'string' && p.trim())
        .flatMap(p => [p.trim(), normalizeProjectRootPath(p.trim())])
        .filter(Boolean),
    )];
    if (!variants.length) return { updatedConversations: 0, updatedRuns: 0, projectRoot: cleanNew };
    const placeholders = variants.map(() => '?').join(',');
    const nowIso = new Date().toISOString();
    return this.transaction(() => {
      const convRes = this.db.prepare(`
        UPDATE sa_conversations SET project_root=?, updated=? WHERE project_root IN (${placeholders})
      `).run(cleanNew, nowIso, ...variants);
      const runRes = this.db.prepare(`
        UPDATE sa_runs SET project_root=? WHERE project_root IN (${placeholders})
      `).run(cleanNew, ...variants);
      return {
        updatedConversations: Number(convRes?.changes || 0),
        updatedRuns: Number(runRes?.changes || 0),
        projectRoot: cleanNew,
      };
    });
  }

  renameConversation(id, title) {
    if (!id || typeof id !== 'string') throw new Error('INVALID_CONVERSATION_ID');
    const clean = redactSecrets(String(title ?? '').trim().replace(/\s+/g, ' ').slice(0, 120));
    if (!clean) throw new Error('INVALID_CONVERSATION_TITLE');
    const nowIso = new Date().toISOString();
    const existing = this.db.prepare('SELECT id FROM sa_conversations WHERE id=?').get(id);
    if (!existing) {
      this.db.prepare(`
        INSERT INTO sa_conversations(id, title, project_root, latest_run_id, archived, manual_title, created, updated)
        VALUES(?,?,NULL,NULL,0,1,?,?)
      `).run(id, clean, nowIso, nowIso);
    } else {
      this.db.prepare('UPDATE sa_conversations SET title=?, manual_title=1, updated=? WHERE id=?').run(clean, nowIso, id);
    }
    this.#emit({
      schemaVersion: 1,
      eventId: randomUUID(),
      type: 'conversation.updated',
      conversationId: id,
      timestamp: nowIso,
      payload: { title: clean, manualTitle: true },
    });
    return { id, title: clean, manualTitle: true, updated: nowIso };
  }

  listConversationRunIds(id) {
    if (!id || typeof id !== 'string') return [];
    const runRows = this.db.prepare(`
      SELECT DISTINCT id FROM (
        SELECT id FROM sa_runs WHERE conversation=?
        UNION
        SELECT run AS id FROM sa_requests WHERE conversation=? AND run IS NOT NULL
        UNION
        SELECT latest_run_id AS id FROM sa_conversations WHERE id=? AND latest_run_id IS NOT NULL
      )
    `).all(id, id, id);
    return runRows.map(r => r.id).filter(Boolean);
  }

  deleteConversation(id) {
    if (!id || typeof id !== 'string') throw new Error('INVALID_CONVERSATION_ID');
    const result = this.transaction(() => {
      const runIds = this.listConversationRunIds(id);

      this.db.prepare('DELETE FROM sa_messages WHERE conversation_id=?').run(id);
      this.db.prepare('DELETE FROM sa_requests WHERE conversation=?').run(id);

      for (const runId of runIds) {
        this.activeTestsByRun.delete(runId);
        this.db.prepare('DELETE FROM sa_legacy_followup_audit WHERE run_id=? OR original_parent_run_id=?').run(runId, runId);
        this.db.prepare('DELETE FROM sa_handoffs WHERE run_id=? OR work_id=?').run(runId, runId);
        this.db.prepare('DELETE FROM sa_workflow_sessions WHERE work_id=? OR current_run_id=?').run(runId, runId);
        this.db.prepare('DELETE FROM sa_messages WHERE run_id=?').run(runId);
        this.db.prepare('DELETE FROM sa_requests WHERE run=?').run(runId);
        this.db.prepare('DELETE FROM sa_events WHERE run_id=? OR task IN (SELECT id FROM sa_tasks WHERE run=?)').run(runId, runId);
        this.db.prepare('DELETE FROM sa_deliveries WHERE run_id=?').run(runId);
        this.db.prepare('DELETE FROM sa_artifacts WHERE run_id=?').run(runId);
        this.db.prepare('DELETE FROM sa_approvals WHERE run_id=?').run(runId);
        this.db.prepare('DELETE FROM sa_usage WHERE run_id=?').run(runId);
        this.db.prepare('DELETE FROM sa_workspaces WHERE run_id=?').run(runId);
        this.db.prepare('DELETE FROM sa_attempts WHERE task IN (SELECT id FROM sa_tasks WHERE run=?)').run(runId);
        this.db.prepare('DELETE FROM sa_task_dependencies WHERE task_id IN (SELECT id FROM sa_tasks WHERE run=?) OR depends_on_task_id IN (SELECT id FROM sa_tasks WHERE run=?)').run(runId, runId);
        this.db.prepare('DELETE FROM sa_tasks WHERE run=?').run(runId);
        this.db.prepare('DELETE FROM sa_runs WHERE id=?').run(runId);
      }

      this.db.prepare('DELETE FROM sa_legacy_followup_audit WHERE conversation_id=?').run(id);
      this.db.prepare('DELETE FROM sa_handoffs WHERE conversation_id=?').run(id);
      this.db.prepare('DELETE FROM sa_workflow_sessions WHERE conversation_id=?').run(id);
      this.db.prepare('DELETE FROM sa_deliveries WHERE conversation_id=?').run(id);
      this.db.prepare('DELETE FROM sa_queued_messages WHERE conversation_id=?').run(id);
      this.db.prepare('DELETE FROM sa_conversation_queue_state WHERE conversation_id=?').run(id);
      this.db.prepare('DELETE FROM sa_steers WHERE conversation_id=?').run(id);
      this.db.prepare('UPDATE sa_conversations SET parent_conversation_id=NULL, fork_from_message_id=NULL WHERE parent_conversation_id=?').run(id);
      this.db.prepare('DELETE FROM sa_conversations WHERE id=?').run(id);
      return { deleted: true, id, deletedRunIds: runIds };
    });
    this.#emit({
      schemaVersion: 1,
      eventId: randomUUID(),
      type: 'conversation.deleted',
      conversationId: id,
      timestamp: new Date().toISOString(),
      payload: { deletedRunIds: result.deletedRunIds },
    });
    return result;
  }

  addMessage({ conversationId, runId = null, role, content, mentions = [], metadata = {} }, options = {}) {
    if (!conversationId || typeof conversationId !== 'string') throw new Error('INVALID_CONVERSATION_ID');
    if (!['user', 'assistant', 'system'].includes(role)) throw new Error('INVALID_MESSAGE_ROLE');
    const eventBuffer = Array.isArray(options?.eventBuffer) ? options.eventBuffer : null;
    const id = randomUUID();
    const safeContent = redactSecrets(String(content ?? ''));
    const safeMentions = redactSecrets(Array.isArray(mentions) ? mentions : []);
    const safeMeta = redactSecrets(metadata ?? {});
    const created = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO sa_messages(id,conversation_id,run_id,role,content,mentions_json,metadata_json,created)
      VALUES(?,?,?,?,?,?,?,?)
    `).run(id, conversationId, runId, role, safeContent, JSON.stringify(safeMentions), JSON.stringify(safeMeta), created);

    // Ensure conversation thread exists and bump its updated timestamp.
    const existingConv = this.db.prepare('SELECT id FROM sa_conversations WHERE id=?').get(conversationId);
    if (!existingConv) {
      const initialTitle = role === 'user' ? safeContent.slice(0, 120) : '新对话';
      this.upsertConversation({ id: conversationId, title: initialTitle, latestRunId: runId });
    } else {
      this.db.prepare('UPDATE sa_conversations SET latest_run_id=COALESCE(?, latest_run_id), updated=? WHERE id=?')
        .run(runId, created, conversationId);
    }

    const record = { id, conversationId, runId, role, content: safeContent, mentions: safeMentions, metadata: safeMeta, created };
    if (runId) {
      const firstTask = this.db.prepare('SELECT id FROM sa_tasks WHERE run=? ORDER BY rowid LIMIT 1').get(runId);
      if (firstTask) {
        this.event(firstTask.id, null, 'conversation.message', {
          messageId: id, role, content: safeContent.slice(0, 600),
        }, { runId, eventBuffer });
      }
    } else {
      const msgEvt = {
        schemaVersion: 1,
        eventId: randomUUID(),
        conversationId,
        runId: null,
        type: 'conversation.message',
        timestamp: created,
        payload: { messageId: id, role, content: safeContent.slice(0, 600) },
      };
      if (eventBuffer) eventBuffer.push(msgEvt);
      else this.#emit(msgEvt);
    }
    return record;
  }

  listMessages(conversationId) {
    if (!conversationId) return [];
    return this.db.prepare('SELECT * FROM sa_messages WHERE conversation_id=? ORDER BY rowid ASC').all(conversationId).map(r => ({
      id: r.id,
      conversationId: r.conversation_id,
      runId: r.run_id,
      role: r.role,
      content: r.content,
      mentions: JSON.parse(r.mentions_json || '[]'),
      metadata: JSON.parse(r.metadata_json || '{}'),
      created: r.created,
    }));
  }

  /**
   * Roll back conversation messages to (or before) a specific messageId.
   * When inclusive=true, the target message itself is also removed (and returned so the UI can load it for re-editing).
   */
  rollbackMessages(conversationId, messageId, { inclusive = true } = {}) {
    if (!conversationId || typeof conversationId !== 'string') throw new Error('INVALID_CONVERSATION_ID');
    if (!messageId || typeof messageId !== 'string') throw new Error('INVALID_MESSAGE_ID');
    return this.transaction(() => {
      const target = this.db
        .prepare('SELECT rowid, * FROM sa_messages WHERE id=? AND conversation_id=?')
        .get(messageId, conversationId);
      if (!target) throw new Error('Message not found');

      const rolledBackMessage = {
        id: target.id,
        conversationId: target.conversation_id,
        runId: target.run_id,
        role: target.role,
        content: target.content,
        mentions: JSON.parse(target.mentions_json || '[]'),
        metadata: JSON.parse(target.metadata_json || '{}'),
        created: target.created,
      };

      const op = inclusive ? '>=' : '>';
      const info = this.db
        .prepare(`DELETE FROM sa_messages WHERE conversation_id=? AND rowid ${op} ?`)
        .run(conversationId, target.rowid);

      const remaining = this.listMessages(conversationId);
      const latestRunId = [...remaining].reverse().find(m => m.runId)?.runId ?? null;
      const nowIso = new Date().toISOString();
      this.db
        .prepare('UPDATE sa_conversations SET latest_run_id=?, updated=? WHERE id=?')
        .run(latestRunId, nowIso, conversationId);

      return {
        conversationId,
        removedCount: Number(info.changes || 0),
        rolledBackMessage,
        latestRunId,
        messages: remaining,
      };
    });
  }

  /**
   * Fork a conversation into a brand-new thread containing all messages up to (and including) upToMessageId.
   */
  forkConversation(conversationId, upToMessageId = null, customTitle = null) {
    if (!conversationId || typeof conversationId !== 'string') throw new Error('INVALID_CONVERSATION_ID');
    return this.transaction(() => {
      const sourceConv = this.db.prepare('SELECT * FROM sa_conversations WHERE id=?').get(conversationId);
      let rows;
      if (upToMessageId) {
        const target = this.db
          .prepare('SELECT rowid FROM sa_messages WHERE id=? AND conversation_id=?')
          .get(upToMessageId, conversationId);
        if (!target) throw new Error('Message not found');
        rows = this.db
          .prepare('SELECT * FROM sa_messages WHERE conversation_id=? AND rowid <= ? ORDER BY rowid ASC')
          .all(conversationId, target.rowid);
      } else {
        rows = this.db
          .prepare('SELECT * FROM sa_messages WHERE conversation_id=? ORDER BY rowid ASC')
          .all(conversationId);
      }

      const newConvId = randomUUID();
      const nowIso = new Date().toISOString();
      const baseTitle = (customTitle || sourceConv?.title || rows.find(r => r.role === 'user')?.content || '新对话')
        .trim()
        .replace(/\s+/g, ' ')
        .slice(0, 100);
      const forkedTitle = customTitle
        ? baseTitle
        : (baseTitle.endsWith('（分叉）') ? baseTitle : `${baseTitle}（分叉）`);
      const effectiveForkMsgId = upToMessageId || (rows.length ? rows[rows.length - 1].id : null);

      this.db.prepare(`
        INSERT INTO sa_conversations(id, title, project_root, latest_run_id, archived, parent_conversation_id, fork_from_message_id, created, updated)
        VALUES(?,?,?,NULL,0,?,?,?,?)
      `).run(newConvId, forkedTitle, sourceConv?.project_root ?? null, conversationId, effectiveForkMsgId, nowIso, nowIso);

      const insertMsg = this.db.prepare(`
        INSERT INTO sa_messages(id,conversation_id,run_id,role,content,mentions_json,metadata_json,created)
        VALUES(?,?,?,?,?,?,?,?)
      `);
      for (const r of rows) {
        const meta = JSON.parse(r.metadata_json || '{}');
        meta.forkedFrom = { conversationId, messageId: r.id };
        meta.originMessageId = meta.originMessageId || r.id;
        insertMsg.run(
          randomUUID(),
          newConvId,
          null,
          r.role,
          r.content,
          r.mentions_json || '[]',
          JSON.stringify(meta),
          r.created || nowIso,
        );
      }

      return {
        id: newConvId,
        title: forkedTitle,
        body: forkedTitle,
        projectRoot: sourceConv?.project_root ?? null,
        runId: null,
        plan: [],
        messages: this.listMessages(newConvId),
        approvals: [],
        workspaces: [],
        usage: null,
        state: 'DIRECT',
        parentConversationId: conversationId,
        forkFromMessageId: effectiveForkMsgId,
        forkedFrom: { conversationId, messageId: upToMessageId },
        created: nowIso,
        updated: nowIso,
      };
    });
  }

  appendTasksToRun(runId, specs) {
    if (!Array.isArray(specs) || !specs.length) return [];
    return this.transaction(() => {
      const existing = this.db.prepare('SELECT id, plan_key, state FROM sa_tasks WHERE run=?').all(runId);
      if (existing.length + specs.length > this.policy.maxTasksPerRun) {
        const err = new Error(`Run exceeds maxTasksPerRun (${this.policy.maxTasksPerRun})`);
        err.code = 'BUDGET_TASKS_EXCEEDED';
        throw err;
      }
      const keyMap = new Map(existing.map(r => [r.plan_key, { id: r.id, state: r.state }]));
      for (const spec of specs) {
        if (keyMap.has(spec.id)) throw new Error(`Duplicate task ID: ${spec.id}`);
        const depth = spec.depth ?? 1;
        if (depth > this.policy.maxDelegationDepth) {
          const err = new Error(`Delegation depth ${depth} exceeds maxDelegationDepth (${this.policy.maxDelegationDepth})`);
          err.code = 'DELEGATION_DEPTH_EXCEEDED';
          throw err;
        }
        keyMap.set(spec.id, { id: randomUUID(), state: 'CREATED', isNew: true, spec });
      }

      // Verify all dependencies exist and new subgraph is acyclic.
      const visiting = new Set();
      const visited = new Set();
      const visit = key => {
        if (visited.has(key)) return;
        if (visiting.has(key)) throw new Error('Cyclic dependencies');
        const entry = keyMap.get(key);
        if (!entry) throw new Error(`Unknown dependency: ${key}`);
        if (!entry.isNew) { visited.add(key); return; }
        visiting.add(key);
        for (const dep of entry.spec.dependsOn ?? []) {
          if (!keyMap.has(dep)) throw new Error(`Unknown dependency: ${dep}`);
          visit(dep);
        }
        visiting.delete(key);
        visited.add(key);
      };
      for (const spec of specs) visit(spec.id);

      const depStmt = this.db.prepare('INSERT OR IGNORE INTO sa_task_dependencies(task_id,depends_on_task_id) VALUES(?,?)');
      const createdIds = [];
      for (const spec of specs) {
        const entry = keyMap.get(spec.id);
        const deps = spec.dependsOn ?? [];
        const allDepsDone = deps.every(k => keyMap.get(k)?.state === 'SUCCEEDED');
        const state = spec.state || (allDepsDone ? 'READY' : 'BLOCKED');
        entry.state = state;
        const safeSpec = redactSecrets({
          ...this.#withRoleSnapshot(spec),
          dependsOn: deps,
          kind: spec.kind || 'execute',
          roleId: spec.roleId ?? null,
          depth: spec.depth ?? 1,
        });
        this.db.prepare(`
          INSERT INTO sa_tasks(id,run,plan_key,spec,state,acceptance_state,parent_id,role_id,kind,workspace_id,depth,max_retries,version)
          VALUES(?,?,?,?,?,'pending',?,?,?,?,?,?,1)
        `).run(
          entry.id, runId, spec.id, JSON.stringify(safeSpec), state,
          spec.parentId ?? null, spec.roleId ?? null, safeSpec.kind, spec.workspaceId ?? null, safeSpec.depth,
          spec.maxRetries ?? this.policy.maxRetriesPerTask,
        );
        for (const depKey of deps) {
          depStmt.run(entry.id, keyMap.get(depKey).id);
        }
        this.event(entry.id, null, 'task.created', {
          state,
          planKey: spec.id,
          agentId: spec.agentId,
          roleId: spec.roleId ?? null,
          kind: safeSpec.kind,
        }, { runId, agentId: spec.agentId });
        createdIds.push(entry.id);
      }
      this.db
        .prepare("UPDATE sa_runs SET status='ACTIVE', updated=CURRENT_TIMESTAMP WHERE id=? AND status='COMPLETED'")
        .run(runId);
      return createdIds.map(id => this.get(id));
    });
  }

  addTaskToRun(runId, spec) {
    return this.transaction(() => {
      const existing = this.db.prepare('SELECT id, plan_key, state FROM sa_tasks WHERE run=?').all(runId);
      if (existing.length >= this.policy.maxTasksPerRun) {
        const err = new Error(`Run exceeds maxTasksPerRun (${this.policy.maxTasksPerRun})`);
        err.code = 'BUDGET_TASKS_EXCEEDED';
        throw err;
      }
      const depth = spec.depth ?? 1;
      if (depth > this.policy.maxDelegationDepth) {
        const err = new Error(`Delegation depth ${depth} exceeds maxDelegationDepth (${this.policy.maxDelegationDepth})`);
        err.code = 'DELEGATION_DEPTH_EXCEEDED';
        throw err;
      }
      const byKey = new Map(existing.map(r => [r.plan_key, r]));
      if (byKey.has(spec.id)) throw new Error('Duplicate task ID');
      const deps = spec.dependsOn ?? [];
      for (const depKey of deps) {
        if (!byKey.has(depKey)) throw new Error(`Unknown dependency: ${depKey}`);
      }
      const allDepsDone = deps.every(depKey => byKey.get(depKey).state === 'SUCCEEDED');
      const state = spec.state || (allDepsDone ? 'READY' : 'BLOCKED');
      const taskId = randomUUID();
      const safeSpec = redactSecrets({
        ...this.#withRoleSnapshot(spec),
        dependsOn: deps,
        kind: spec.kind || 'execute',
        depth,
      });
      this.db.prepare(`
        INSERT INTO sa_tasks(id,run,plan_key,spec,state,acceptance_state,parent_id,role_id,kind,workspace_id,depth,max_retries,version)
        VALUES(?,?,?,?,?,'pending',?,?,?,?,?,?,1)
      `).run(
        taskId, runId, spec.id, JSON.stringify(safeSpec), state,
        spec.parentId ?? null, spec.roleId ?? null, safeSpec.kind, spec.workspaceId ?? null, depth,
        spec.maxRetries ?? this.policy.maxRetriesPerTask,
      );
      const depStmt = this.db.prepare('INSERT OR IGNORE INTO sa_task_dependencies(task_id,depends_on_task_id) VALUES(?,?)');
      for (const depKey of deps) {
        depStmt.run(taskId, byKey.get(depKey).id);
      }
      this.event(taskId, null, 'task.created', {
        state,
        planKey: spec.id,
        agentId: spec.agentId,
        roleId: spec.roleId ?? null,
        kind: safeSpec.kind,
      }, { runId, agentId: spec.agentId });
      return this.get(taskId);
    });
  }

  #resolveRunConversationId(runId, runRow = null) {
    const direct = typeof runRow?.conversation === 'string' && runRow.conversation.trim()
      ? runRow.conversation.trim()
      : null;
    if (direct) return direct;
    try {
      const req = this.db
        .prepare("SELECT conversation FROM sa_requests WHERE run=? AND conversation IS NOT NULL AND TRIM(conversation) != '' ORDER BY rowid DESC LIMIT 1")
        .get(runId);
      if (req?.conversation) return req.conversation.trim();
      const conv = this.db
        .prepare('SELECT id FROM sa_conversations WHERE latest_run_id=? ORDER BY rowid DESC LIMIT 1')
        .get(runId);
      if (conv?.id) return conv.id;
    } catch {}
    return null;
  }

  #loadRunCoreData(runId) {
    const row = this.db.prepare('SELECT * FROM sa_runs WHERE id=?').get(runId);
    if (!row) return null;
    const tasks = this.tasks(runId);
    const rawApprovals = this.listApprovals(runId);
    const artifacts = this.listArtifacts(runId);
    const workspaces = this.listWorkspaces(runId);
    const activeTests = this.listActiveTests(runId);
    return { row, tasks, rawApprovals, artifacts, workspaces, activeTests };
  }

  #buildRoundWaitingItems({ runId, tasks = [], rawApprovals = [], activeTests = [] } = {}) {
    const items = [];
    for (const t of activeTests) {
      items.push({
        kind: 'test',
        id: t.id,
        command: t.command || '测试',
        label: `运行测试：${t.command || '项目测试'}`,
        runId,
        taskId: t.taskId || null,
      });
    }
    const approvalTaskIds = new Set();
    for (const ap of rawApprovals) {
      if (ap.decision !== 'pending') continue;
      if (ap.taskId) approvalTaskIds.add(ap.taskId);
      items.push({
        kind: 'approval',
        id: ap.id,
        approvalKind: ap.kind,
        label: `${ap.kind === 'git_merge' ? 'Git 合并审批：' : '人工审批：'}${ap.title || '待处理'}`,
        runId,
        taskId: ap.taskId || null,
      });
    }
    for (const t of tasks) {
      if (['SUCCEEDED', 'CANCELLED', 'FAILED', 'INTERRUPTED'].includes(t.state)) continue;
      if (t.state === 'WAITING_APPROVAL' && approvalTaskIds.has(t.taskId)) continue;
      const actor = t.roleName ? `@${t.roleName}` : (t.agent || t.agentId || 'Orca');
      const statusLabel = t.latestTool
        ? `工具 ${t.latestTool}`
        : t.state === 'RUNNING'
          ? '执行中'
          : t.state === 'WAITING_AGENT'
            ? '等待 Agent 响应'
            : t.state === 'CANCEL_REQUESTED'
              ? '停止确认中'
              : t.state === 'BLOCKED'
                ? '等待前置依赖'
                : t.state === 'WAITING_APPROVAL'
                  ? '等待人工审批'
                  : '待执行';
      const obj = String(t.objective || t.planKey || '').replace(/\s+/g, ' ').trim();
      items.push({
        kind: 'task',
        taskId: t.taskId,
        state: t.state,
        actor,
        latestTool: t.latestTool || null,
        label: `${actor} · ${statusLabel}${obj ? `（${obj.slice(0, 60)}${obj.length > 60 ? '…' : ''}）` : ''}`,
        runId,
      });
    }
    return items;
  }

  #formatDeliveryRow(r) {
    if (!r) return null;
    return {
      id: r.id,
      workId: r.work_id,
      runId: r.run_id,
      conversationId: r.conversation_id ?? null,
      roundNo: Number(r.round_no || 1),
      title: r.title,
      summary: r.summary ?? null,
      branch: r.branch ?? null,
      commitSha: r.commit_sha ?? null,
      mergeApprovalId: r.merge_approval_id ?? null,
      diffArtifactId: r.diff_artifact_id ?? null,
      testArtifactId: r.test_artifact_id ?? null,
      reviewTaskId: r.review_task_id ?? null,
      acceptanceStatus: r.acceptance_status || 'pending',
      acceptanceFeedback: r.acceptance_feedback ?? null,
      acceptedAt: r.accepted_at ?? null,
      followupRunId: r.followup_run_id ?? null,
      created: r.created,
      updated: r.updated,
    };
  }

  #formatLegacyFollowupAuditRow(r) {
    if (!r) return null;
    let siblingRunIds = [];
    try {
      const parsed = JSON.parse(r.sibling_run_ids_json || '[]');
      if (Array.isArray(parsed)) siblingRunIds = parsed;
    } catch {}
    return {
      id: r.id,
      originalParentRunId: r.original_parent_run_id,
      runId: r.run_id,
      workId: r.work_id ?? null,
      conversationId: r.conversation_id ?? null,
      deliveryId: r.delivery_id ?? null,
      deliveryAcceptanceStatus: r.delivery_acceptance_status ?? null,
      deliveryFollowupRunId: r.delivery_followup_run_id ?? null,
      canonicalRunId: r.canonical_run_id ?? null,
      resolution: r.resolution,
      reason: r.reason,
      siblingRunIds,
      migratedAt: r.migrated_at,
    };
  }

  listLegacyFollowupAudits({ workId = null, parentRunId = null, runId = null, conversationId = null } = {}) {
    const clauses = [];
    const params = [];
    if (workId) {
      clauses.push('work_id = ?');
      params.push(workId);
    }
    if (parentRunId) {
      clauses.push('original_parent_run_id = ?');
      params.push(parentRunId);
    }
    if (runId) {
      clauses.push('run_id = ?');
      params.push(runId);
    }
    if (conversationId) {
      clauses.push('conversation_id = ?');
      params.push(conversationId);
    }
    const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM sa_legacy_followup_audit ${whereSql} ORDER BY migrated_at ASC, rowid ASC`)
      .all(...params);
    return rows.map(r => this.#formatLegacyFollowupAuditRow(r));
  }

  #enrichDelivery(delivery, coreData = null) {
    if (!delivery) return null;
    const data = coreData || this.#loadRunCoreData(delivery.runId);
    const ev = resolveDeliveryEvidence(delivery, {
      artifacts: data?.artifacts || [],
      workspaces: data?.workspaces || [],
      tasks: data?.tasks || [],
      approvals: data?.rawApprovals || [],
    });
    const rawAudit = delivery.runId
      ? this.db.prepare('SELECT * FROM sa_legacy_followup_audit WHERE run_id=?').get(delivery.runId)
      : null;
    const legacyAudit = this.#formatLegacyFollowupAuditRow(rawAudit);
    return {
      ...delivery,
      mergeApproval: ev.mergeApproval,
      legacyAudit,
      evidence: {
        versionLabel: ev.versionLabel,
        isMergeLike: ev.isMergeLike,
        hasAny: ev.hasAny,
        diff: ev.diff,
        test: ev.test,
        review: ev.review,
        mergeApproval: ev.mergeApproval,
        sig: ev.sig,
      },
    };
  }

  beginTestRun({ runId, taskId = null, command = '', cwd = null } = {}) {
    if (!runId || typeof runId !== 'string') return null;
    const id = randomUUID();
    const startedAt = new Date().toISOString();
    const entry = {
      id,
      runId,
      taskId: taskId || null,
      command: String(command || '项目测试').slice(0, 200),
      cwd: cwd || null,
      startedAt,
    };
    let map = this.activeTestsByRun.get(runId);
    if (!map) {
      map = new Map();
      this.activeTestsByRun.set(runId, map);
    }
    map.set(id, entry);
    const runRow = this.db.prepare('SELECT conversation, work_id FROM sa_runs WHERE id=?').get(runId);
    const convId = this.#resolveRunConversationId(runId, runRow);
    this.#emit({
      schemaVersion: 1,
      eventId: randomUUID(),
      type: 'test.started',
      conversationId: convId,
      runId,
      taskId: taskId || undefined,
      timestamp: startedAt,
      payload: {
        testRunId: id,
        runId,
        workId: runRow?.work_id || runId,
        taskId: taskId || null,
        command: entry.command,
        startedAt,
      },
    });
    return entry;
  }

  endTestRun(runId, testRunId, { ok = null, exitCode = null, artifactId = null, command = null } = {}) {
    if (!runId || !testRunId) return null;
    const map = this.activeTestsByRun.get(runId);
    const entry = map?.get(testRunId) || null;
    if (map) {
      map.delete(testRunId);
      if (map.size === 0) this.activeTestsByRun.delete(runId);
    }
    const nowIso = new Date().toISOString();
    const runRow = this.db.prepare('SELECT conversation, work_id FROM sa_runs WHERE id=?').get(runId);
    const convId = this.#resolveRunConversationId(runId, runRow);

    let updatedDelivery = null;
    if (artifactId) {
      const pendingDelivery = this.db
        .prepare("SELECT * FROM sa_deliveries WHERE run_id=? AND acceptance_status='pending'")
        .get(runId);
      if (pendingDelivery) {
        this.db.prepare('UPDATE sa_deliveries SET test_artifact_id=?, updated=? WHERE id=?')
          .run(artifactId, nowIso, pendingDelivery.id);
        updatedDelivery = this.getDelivery(pendingDelivery.id, { includeEvidence: true });
      }
    }

    this.#emit({
      schemaVersion: 1,
      eventId: randomUUID(),
      type: 'test.finished',
      conversationId: convId,
      runId,
      taskId: entry?.taskId || undefined,
      timestamp: nowIso,
      payload: {
        testRunId,
        runId,
        workId: runRow?.work_id || runId,
        taskId: entry?.taskId || null,
        command: command || entry?.command || null,
        ok,
        exitCode,
        artifactId,
      },
    });
    if (updatedDelivery) {
      this.#emit({
        schemaVersion: 1,
        eventId: randomUUID(),
        type: 'delivery.updated',
        conversationId: updatedDelivery.conversationId || convId,
        runId,
        timestamp: nowIso,
        payload: {
          delivery: updatedDelivery,
          workId: updatedDelivery.workId,
          status: updatedDelivery.acceptanceStatus,
        },
      });
    }
    return entry;
  }

  listActiveTests(runId) {
    if (!runId) return [];
    const map = this.activeTestsByRun.get(runId);
    return map ? [...map.values()].map(t => ({ ...t })) : [];
  }

  ensureDeliveryForRun(runId, options = {}) {
    if (!runId || typeof runId !== 'string') throw new Error('Run ID required');
    const core = this.#loadRunCoreData(runId);
    if (!core) throw new Error('Run not found');
    const { row, tasks, rawApprovals, artifacts, workspaces } = core;
    const workId = (typeof row.work_id === 'string' && row.work_id.trim()) ? row.work_id.trim() : row.id;
    const roundNo = Number(row.delivery_round || 1);
    const conversationId = this.#resolveRunConversationId(runId, row);

    const reversedWs = [...workspaces].reverse();
    const reversedArts = [...artifacts].reverse();
    const reversedTasks = [...tasks].reverse();

    const approvedMerge = options.mergeApprovalId
      ? (rawApprovals.find(a => a.id === options.mergeApprovalId) || null)
      : (rawApprovals.find(a => a.kind === 'git_merge' && a.decision === 'approved') || null);

    const resolvedWs = reversedWs.find(w => w.status === 'INTEGRATED' || w.status === 'COMPLETED') || reversedWs[0] || null;
    const diffArt = options.diffArtifactId
      ? (artifacts.find(a => a.id === options.diffArtifactId) || null)
      : (reversedArts.find(a => ['integration_diff', 'merge_conflict', 'git_diff'].includes(a.kind) && a.content)
          || reversedArts.find(a => ['integration_diff', 'git_diff'].includes(a.kind))
          || null);
    const testArt = options.testArtifactId
      ? (artifacts.find(a => a.id === options.testArtifactId) || null)
      : (reversedArts.find(a => a.kind === 'test_output') || null);
    const reviewTask = options.reviewTaskId
      ? (tasks.find(t => t.taskId === options.reviewTaskId) || null)
      : (reversedTasks.find(t => t.kind === 'review' && t.state === 'SUCCEEDED')
          || reversedTasks.find(t => t.kind === 'review')
          || null);

    const branch = options.branch
      ?? approvedMerge?.payload?.targetBranch
      ?? resolvedWs?.branch
      ?? diffArt?.metadata?.integrationBranch
      ?? diffArt?.metadata?.branch
      ?? null;
    const commitSha = options.commitSha
      ?? resolvedWs?.headCommit
      ?? approvedMerge?.payload?.expectedHeadCommit
      ?? diffArt?.metadata?.headCommit
      ?? testArt?.metadata?.headCommit
      ?? null;

    const summaryParts = [];
    const diffText = diffArt?.metadata?.diffSummary || resolvedWs?.diffSummary || '';
    if (diffText) summaryParts.push(`变更：${diffText.split(/\r?\n/).map(s => s.trim()).filter(Boolean)[0]}`);
    if (testArt) summaryParts.push(`测试：${testArt.metadata?.ok === true ? '通过' : '未通过'}${testArt.metadata?.command ? ` (${testArt.metadata.command})` : ''}`);
    if (reviewTask?.state === 'SUCCEEDED') summaryParts.push(`审查：${reviewTask.acceptanceState === 'passed' ? '通过' : '已完成'}`);
    if (approvedMerge) summaryParts.push(`Git 合并审批：已批准合并到 ${approvedMerge.payload?.targetBranch || 'main'}`);
    if (!summaryParts.length) {
      const doneExec = reversedTasks.find(t => t.state === 'SUCCEEDED' && t.result);
      if (doneExec?.result) summaryParts.push(String(doneExec.result).replace(/\s+/g, ' ').trim().slice(0, 140));
    }

    const title = redactSecrets(String(options.title || row.goal || '工程交付').trim().slice(0, 160));
    const summary = redactSecrets(String(options.summary || summaryParts.join(' · ') || `第 ${roundNo} 轮交付已完成`).slice(0, 800));
    const nowIso = new Date().toISOString();

    const existing = this.db.prepare('SELECT * FROM sa_deliveries WHERE run_id=?').get(runId);
    let deliveryId;
    let changed = false;

    if (existing) {
      deliveryId = existing.id;
      if (existing.acceptance_status === 'pending') {
        this.db.prepare(`
          UPDATE sa_deliveries
          SET title=?,
              summary=?,
              branch=COALESCE(?, branch),
              commit_sha=COALESCE(?, commit_sha),
              merge_approval_id=COALESCE(?, merge_approval_id),
              diff_artifact_id=COALESCE(?, diff_artifact_id),
              test_artifact_id=COALESCE(?, test_artifact_id),
              review_task_id=COALESCE(?, review_task_id),
              updated=?
          WHERE id=?
        `).run(
          title,
          summary,
          branch,
          commitSha,
          approvedMerge?.id ?? null,
          diffArt?.id ?? null,
          testArt?.id ?? null,
          reviewTask?.taskId ?? null,
          nowIso,
          existing.id,
        );
        changed = true;
      }
    } else {
      deliveryId = randomUUID();
      this.db.prepare(`
        INSERT INTO sa_deliveries(
          id, work_id, run_id, conversation_id, round_no, title, summary, branch, commit_sha,
          merge_approval_id, diff_artifact_id, test_artifact_id, review_task_id,
          acceptance_status, acceptance_feedback, accepted_at, followup_run_id, created, updated
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',NULL,NULL,NULL,?,?)
      `).run(
        deliveryId,
        workId,
        runId,
        conversationId,
        roundNo,
        title,
        summary,
        branch,
        commitSha,
        approvedMerge?.id ?? null,
        diffArt?.id ?? null,
        testArt?.id ?? null,
        reviewTask?.taskId ?? null,
        nowIso,
        nowIso,
      );
      changed = true;
    }

    const enriched = this.#enrichDelivery(
      this.#formatDeliveryRow(this.db.prepare('SELECT * FROM sa_deliveries WHERE id=?').get(deliveryId)),
      core,
    );
    if (changed) {
      this.#emit({
        schemaVersion: 1,
        eventId: randomUUID(),
        type: 'delivery.updated',
        conversationId,
        runId,
        timestamp: nowIso,
        payload: {
          delivery: enriched,
          workId,
          status: enriched.acceptanceStatus,
        },
      });
    }
    return enriched;
  }

  getDelivery(deliveryId, { includeEvidence = true } = {}) {
    if (!deliveryId) return null;
    const row = this.db.prepare('SELECT * FROM sa_deliveries WHERE id=?').get(deliveryId);
    if (!row) return null;
    const formatted = this.#formatDeliveryRow(row);
    return includeEvidence ? this.#enrichDelivery(formatted) : formatted;
  }

  getDeliveryByRun(runId, { includeEvidence = true } = {}) {
    if (!runId) return null;
    const row = this.db.prepare('SELECT * FROM sa_deliveries WHERE run_id=?').get(runId);
    if (!row) return null;
    const formatted = this.#formatDeliveryRow(row);
    return includeEvidence ? this.#enrichDelivery(formatted) : formatted;
  }

  listDeliveriesForWork(workId, { includeEvidence = true } = {}) {
    if (!workId) return [];
    const rows = this.db.prepare('SELECT * FROM sa_deliveries WHERE work_id=? ORDER BY round_no ASC, created ASC, rowid ASC').all(workId);
    return rows.map(r => {
      const formatted = this.#formatDeliveryRow(r);
      return includeEvidence ? this.#enrichDelivery(formatted) : formatted;
    });
  }

  listDeliveriesForConversation(conversationId, { includeEvidence = false } = {}) {
    if (!conversationId) return [];
    const rows = this.db.prepare('SELECT * FROM sa_deliveries WHERE conversation_id=? ORDER BY created ASC, rowid ASC').all(conversationId);
    return rows.map(r => {
      const formatted = this.#formatDeliveryRow(r);
      return includeEvidence ? this.#enrichDelivery(formatted) : formatted;
    });
  }

  hasPendingDeliveryForConversation(conversationId) {
    if (!conversationId || typeof conversationId !== 'string') return false;
    const row = this.db.prepare(`
      SELECT 1 FROM sa_deliveries d
      LEFT JOIN sa_runs r ON r.id = d.run_id
      WHERE COALESCE(NULLIF(TRIM(d.conversation_id), ''), r.conversation) = ?
        AND d.acceptance_status = 'pending'
      LIMIT 1
    `).get(conversationId);
    return Boolean(row);
  }

  #safeJsonParse(raw, fallback) {
    try {
      const parsed = JSON.parse(raw);
      return parsed ?? fallback;
    } catch {
      return fallback;
    }
  }

  #formatWorkflowSessionRow(r) {
    if (!r) return null;
    const guidance = this.#safeJsonParse(r.user_guidance_json || '[]', []);
    const roundNo = Number(r.current_round_no || 1);
    let priorFailedCount = 0;
    if (roundNo > 1 && r.work_id) {
      const prevHandoff = this.db.prepare(`
        SELECT failing_cases_json, executed_checks_json
        FROM sa_handoffs
        WHERE work_id=? AND round_no < ?
        ORDER BY round_no DESC LIMIT 1
      `).get(r.work_id, roundNo);
      if (prevHandoff) {
        const fc = this.#safeJsonParse(prevHandoff.failing_cases_json || '[]', []);
        const chk = this.#safeJsonParse(prevHandoff.executed_checks_json || '[]', []);
        const failedChks = Array.isArray(chk) ? chk.filter(c => c && c.ok === false) : [];
        priorFailedCount = (Array.isArray(fc) && fc.length > 0) ? fc.length : failedChks.length;
      }
    }
    const isLegacyMode = r.mode === 'agy_codex_accept';
    const normalizedMode = isLegacyMode ? 'duo' : r.mode;
    const builderAgentId = r.executor_agent_id || (isLegacyMode ? 'antigravity' : '');
    const leadAgentId = r.verifier_agent_id || (isLegacyMode ? 'codex' : '');
    const tokenUsage = this.#safeJsonParse(r.token_usage_json || '{}', {});

    return {
      workId: r.work_id,
      conversationId: r.conversation_id ?? null,
      mode: normalizedMode,
      rawMode: r.mode,
      projectRoot: r.project_root ?? null,
      originalGoal: r.original_goal,
      acceptanceCriteria: r.acceptance_criteria ?? '',
      leadAgentId,
      builderAgentId,
      leadAgentName: r.lead_agent_name || leadAgentId,
      builderAgentName: r.builder_agent_name || builderAgentId,
      leadModel: r.lead_model ?? null,
      builderModel: r.builder_model ?? null,
      executorAgentId: builderAgentId,
      verifierAgentId: leadAgentId,
      leadSessionRef: r.lead_session_ref ?? null,
      builderSessionRef: r.builder_session_ref ?? null,
      leadWorktreePath: r.lead_worktree_path ?? null,
      builderWorktreePath: r.builder_worktree_path ?? null,
      builderBranch: r.builder_branch ?? null,
      presetId: r.preset_id ?? null,
      leadSessionMode: r.lead_session_mode ?? null,
      builderSessionMode: r.builder_session_mode ?? null,
      consecutiveNoProgress: Number(r.consecutive_no_progress || 0),
      pendingQuestion: r.pending_question ?? null,
      tokenUsage: tokenUsage && typeof tokenUsage === 'object' ? tokenUsage : {},
      currentRunId: r.current_run_id ?? null,
      currentRoundNo: roundNo,
      priorFailedCount,
      phase: r.phase || 'lead_planning',
      ownerRole: r.owner_role || 'lead',
      ownerLabel: r.owner_label || '',
      nextStep: r.next_step || '',
      paused: Boolean(r.paused),
      pauseReason: r.pause_reason ?? null,
      blockingReason: r.blocking_reason ?? null,
      maxRounds: Number(r.max_rounds || 4),
      userGuidance: Array.isArray(guidance) ? guidance : [],
      testCommand: r.test_command ?? null,
      targetBranch: r.target_branch ?? null,
      autoAcceptOnPass: Boolean(r.auto_accept_on_pass),
      created: r.created,
      updated: r.updated,
    };
  }

  #emitWorkflowUpdated(session, extra = {}) {
    if (!session) return;
    this.#emit({
      schemaVersion: 1,
      eventId: randomUUID(),
      type: 'workflow.updated',
      conversationId: session.conversationId ?? null,
      runId: session.currentRunId ?? session.workId,
      timestamp: session.updated || new Date().toISOString(),
      payload: {
        workId: session.workId,
        mode: session.mode,
        phase: session.phase,
        paused: session.paused,
        pauseReason: session.pauseReason,
        blockingReason: session.blockingReason,
        ownerRole: session.ownerRole,
        ownerLabel: session.ownerLabel,
        nextStep: session.nextStep,
        currentRunId: session.currentRunId,
        currentRoundNo: session.currentRoundNo,
        workflowSession: session,
        ...extra,
      },
    });
  }

  createWorkflowSession({
    workId,
    conversationId = null,
    mode = 'duo',
    projectRoot = null,
    originalGoal,
    acceptanceCriteria = '',
    leadAgentId = null,
    builderAgentId = null,
    leadAgentName = null,
    builderAgentName = null,
    leadModel = null,
    builderModel = null,
    executorAgentId = null,
    verifierAgentId = null,
    leadSessionRef = null,
    builderSessionRef = null,
    leadWorktreePath = null,
    builderWorktreePath = null,
    builderBranch = null,
    presetId = null,
    leadSessionMode = null,
    builderSessionMode = null,
    consecutiveNoProgress = 0,
    pendingQuestion = null,
    tokenUsage = {},
    currentRunId = null,
    currentRoundNo = 1,
    phase = 'lead_planning',
    ownerRole = 'lead',
    ownerLabel = '',
    nextStep = '',
    maxRounds = 4,
    userGuidance = [],
    testCommand = null,
    targetBranch = null,
    autoAcceptOnPass = false,
  } = {}) {
    if (!workId || typeof workId !== 'string') throw new Error('WORK_ID_REQUIRED');
    const isLegacyCompat = mode === 'agy_codex_accept';
    const resolvedBuilderId = String(builderAgentId ?? executorAgentId ?? (isLegacyCompat ? 'antigravity' : '')).trim();
    const resolvedLeadId = String(leadAgentId ?? verifierAgentId ?? (isLegacyCompat ? 'codex' : '')).trim();
    if (!resolvedLeadId || !resolvedBuilderId) {
      throw new Error('DUO_ROLE_AGENT_REQUIRED');
    }
    const normalizedMode = isLegacyCompat ? 'duo' : (mode || 'duo');
    const nowIso = new Date().toISOString();
    const safeGoal = redactSecrets(String(originalGoal || '').trim().slice(0, 8000));
    const safeCriteria = redactSecrets(String(acceptanceCriteria || '').trim().slice(0, 8000));
    const guidanceJson = JSON.stringify(Array.isArray(userGuidance) ? userGuidance : []);
    const tokenUsageJson = JSON.stringify(tokenUsage && typeof tokenUsage === 'object' ? tokenUsage : {});
    this.db.prepare(`
      INSERT INTO sa_workflow_sessions(
        work_id, conversation_id, mode, project_root, original_goal, acceptance_criteria,
        executor_agent_id, verifier_agent_id, lead_agent_name, builder_agent_name,
        lead_model, builder_model,
        lead_session_ref, builder_session_ref, lead_worktree_path, builder_worktree_path,
        builder_branch, preset_id, lead_session_mode, builder_session_mode,
        consecutive_no_progress, pending_question, token_usage_json,
        current_run_id, current_round_no,
        phase, owner_role, owner_label, next_step, paused, pause_reason, blocking_reason,
        max_rounds, user_guidance_json, test_command, target_branch, auto_accept_on_pass, created, updated
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,NULL,NULL,?,?,?,?,?,?,?)
    `).run(
      workId,
      conversationId,
      normalizedMode,
      projectRoot,
      safeGoal,
      safeCriteria,
      resolvedBuilderId,
      resolvedLeadId,
      leadAgentName || resolvedLeadId,
      builderAgentName || resolvedBuilderId,
      leadModel || null,
      builderModel || null,
      leadSessionRef,
      builderSessionRef,
      leadWorktreePath,
      builderWorktreePath,
      builderBranch,
      presetId,
      leadSessionMode,
      builderSessionMode,
      Number(consecutiveNoProgress || 0),
      pendingQuestion,
      tokenUsageJson,
      currentRunId || workId,
      Number(currentRoundNo || 1),
      phase,
      ownerRole,
      ownerLabel,
      nextStep,
      Math.max(1, Number(maxRounds || 4)),
      guidanceJson,
      testCommand,
      targetBranch,
      autoAcceptOnPass ? 1 : 0,
      nowIso,
      nowIso,
    );
    const created = this.getWorkflowSession(workId);
    this.#emitWorkflowUpdated(created);
    return created;
  }

  getWorkflowSession(workId) {
    if (!workId || typeof workId !== 'string') return null;
    const row = this.db.prepare('SELECT * FROM sa_workflow_sessions WHERE work_id=?').get(workId);
    return this.#formatWorkflowSessionRow(row);
  }

  getWorkflowSessionByRun(runId) {
    if (!runId || typeof runId !== 'string') return null;
    const runRow = this.db.prepare('SELECT work_id FROM sa_runs WHERE id=?').get(runId);
    const workId = (typeof runRow?.work_id === 'string' && runRow.work_id.trim()) ? runRow.work_id.trim() : runId;
    return this.getWorkflowSession(workId);
  }

  getWorkflowSessionByConversation(conversationId) {
    if (!conversationId || typeof conversationId !== 'string') return null;
    const row = this.db
      .prepare('SELECT * FROM sa_workflow_sessions WHERE conversation_id=? ORDER BY updated DESC, rowid DESC LIMIT 1')
      .get(conversationId);
    return this.#formatWorkflowSessionRow(row);
  }

  updateWorkflowSession(workId, patch = {}) {
    if (!workId || typeof workId !== 'string') throw new Error('WORK_ID_REQUIRED');
    const nowIso = new Date().toISOString();
    const updatedRow = this.transaction(() => {
      const existing = this.db.prepare('SELECT * FROM sa_workflow_sessions WHERE work_id=?').get(workId);
      if (!existing) {
        const err = new Error(`Workflow session not found: ${workId}`);
        err.code = 'WORKFLOW_NOT_FOUND';
        throw err;
      }
      const nextCurrentRunId = patch.currentRunId !== undefined ? patch.currentRunId : existing.current_run_id;
      const nextRoundNo = patch.currentRoundNo !== undefined ? Number(patch.currentRoundNo) : Number(existing.current_round_no || 1);
      const nextPhase = patch.phase !== undefined ? patch.phase : existing.phase;
      const nextOwnerRole = patch.ownerRole !== undefined ? patch.ownerRole : existing.owner_role;
      const nextOwnerLabel = patch.ownerLabel !== undefined ? patch.ownerLabel : existing.owner_label;
      const nextStep = patch.nextStep !== undefined ? patch.nextStep : existing.next_step;
      const nextPaused = patch.paused !== undefined ? (patch.paused ? 1 : 0) : Number(existing.paused || 0);
      const nextPauseReason = patch.pauseReason !== undefined ? patch.pauseReason : existing.pause_reason;
      const nextBlockingReason = patch.blockingReason !== undefined ? patch.blockingReason : existing.blocking_reason;
      const nextCriteria = patch.acceptanceCriteria !== undefined
        ? redactSecrets(String(patch.acceptanceCriteria || '').trim().slice(0, 8000))
        : existing.acceptance_criteria;
      const nextGuidanceJson = patch.userGuidance !== undefined
        ? JSON.stringify(Array.isArray(patch.userGuidance) ? patch.userGuidance : [])
        : existing.user_guidance_json;
      const nextTestCommand = patch.testCommand !== undefined ? patch.testCommand : existing.test_command;
      const nextTargetBranch = patch.targetBranch !== undefined ? patch.targetBranch : existing.target_branch;
      const nextLeadSessionRef = patch.leadSessionRef !== undefined ? patch.leadSessionRef : existing.lead_session_ref;
      const nextBuilderSessionRef = patch.builderSessionRef !== undefined ? patch.builderSessionRef : existing.builder_session_ref;
      const nextLeadWorktreePath = patch.leadWorktreePath !== undefined ? patch.leadWorktreePath : existing.lead_worktree_path;
      const nextBuilderWorktreePath = patch.builderWorktreePath !== undefined ? patch.builderWorktreePath : existing.builder_worktree_path;
      const nextBuilderBranch = patch.builderBranch !== undefined ? patch.builderBranch : existing.builder_branch;
      const nextLeadSessionMode = patch.leadSessionMode !== undefined ? patch.leadSessionMode : existing.lead_session_mode;
      const nextBuilderSessionMode = patch.builderSessionMode !== undefined ? patch.builderSessionMode : existing.builder_session_mode;
      const nextNoProgress = patch.consecutiveNoProgress !== undefined
        ? Number(patch.consecutiveNoProgress || 0)
        : Number(existing.consecutive_no_progress || 0);
      const nextPendingQuestion = patch.pendingQuestion !== undefined ? patch.pendingQuestion : existing.pending_question;
      const nextTokenUsageJson = patch.tokenUsage !== undefined
        ? JSON.stringify(patch.tokenUsage && typeof patch.tokenUsage === 'object' ? patch.tokenUsage : {})
        : (existing.token_usage_json || '{}');
      const nextLeadModel = patch.leadModel !== undefined ? (patch.leadModel || null) : existing.lead_model;
      const nextBuilderModel = patch.builderModel !== undefined ? (patch.builderModel || null) : existing.builder_model;

      this.db.prepare(`
        UPDATE sa_workflow_sessions
        SET current_run_id=?,
            current_round_no=?,
            phase=?,
            owner_role=?,
            owner_label=?,
            next_step=?,
            paused=?,
            pause_reason=?,
            blocking_reason=?,
            acceptance_criteria=?,
            user_guidance_json=?,
            test_command=?,
            target_branch=?,
            lead_session_ref=?,
            builder_session_ref=?,
            lead_worktree_path=?,
            builder_worktree_path=?,
            builder_branch=?,
            lead_session_mode=?,
            builder_session_mode=?,
            consecutive_no_progress=?,
            pending_question=?,
            token_usage_json=?,
            lead_model=?,
            builder_model=?,
            updated=?
        WHERE work_id=?
      `).run(
        nextCurrentRunId,
        nextRoundNo,
        nextPhase,
        nextOwnerRole,
        nextOwnerLabel,
        nextStep,
        nextPaused,
        nextPauseReason,
        nextBlockingReason,
        nextCriteria,
        nextGuidanceJson,
        nextTestCommand,
        nextTargetBranch,
        nextLeadSessionRef,
        nextBuilderSessionRef,
        nextLeadWorktreePath,
        nextBuilderWorktreePath,
        nextBuilderBranch,
        nextLeadSessionMode,
        nextBuilderSessionMode,
        nextNoProgress,
        nextPendingQuestion,
        nextTokenUsageJson,
        nextLeadModel,
        nextBuilderModel,
        nowIso,
        workId,
      );
      return this.db.prepare('SELECT * FROM sa_workflow_sessions WHERE work_id=?').get(workId);
    });
    const formatted = this.#formatWorkflowSessionRow(updatedRow);
    this.#emitWorkflowUpdated(formatted);
    return formatted;
  }

  appendWorkflowGuidance(workId, content, { targetRole = 'lead' } = {}) {
    if (!workId || typeof workId !== 'string') throw new Error('WORK_ID_REQUIRED');
    const clean = redactSecrets(String(content ?? '').trim().slice(0, 4000));
    if (!clean) {
      const err = new Error('请输入要补充的引导说明');
      err.code = 'EMPTY_GUIDANCE';
      throw err;
    }
    const cleanRole = targetRole === 'builder' ? 'builder' : 'lead';
    const nowIso = new Date().toISOString();
    const result = this.transaction(() => {
      const existing = this.db.prepare('SELECT * FROM sa_workflow_sessions WHERE work_id=?').get(workId);
      if (!existing) {
        const err = new Error(`Workflow session not found: ${workId}`);
        err.code = 'WORKFLOW_NOT_FOUND';
        throw err;
      }
      const list = this.#safeJsonParse(existing.user_guidance_json || '[]', []);
      const entry = {
        id: randomUUID(),
        content: clean,
        targetRole: cleanRole,
        createdAt: nowIso,
        appliedInRound: null,
        appliedStage: null,
      };
      const nextList = [...(Array.isArray(list) ? list : []), entry];
      this.db.prepare('UPDATE sa_workflow_sessions SET user_guidance_json=?, updated=? WHERE work_id=?')
        .run(JSON.stringify(nextList), nowIso, workId);
      const updated = this.db.prepare('SELECT * FROM sa_workflow_sessions WHERE work_id=?').get(workId);
      return { updated, entry };
    });
    const session = this.#formatWorkflowSessionRow(result.updated);
    this.#emitWorkflowUpdated(session, { addedGuidance: result.entry });
    return { session, entry: result.entry };
  }

  markWorkflowGuidanceApplied(workId, guidanceIds = [], { roundNo = null, stage = null } = {}) {
    if (!workId || !Array.isArray(guidanceIds) || guidanceIds.length === 0) return this.getWorkflowSession(workId);
    const idSet = new Set(guidanceIds);
    const nowIso = new Date().toISOString();
    const updatedRow = this.transaction(() => {
      const existing = this.db.prepare('SELECT * FROM sa_workflow_sessions WHERE work_id=?').get(workId);
      if (!existing) return null;
      const list = this.#safeJsonParse(existing.user_guidance_json || '[]', []);
      const nextList = (Array.isArray(list) ? list : []).map(item => (
        item && idSet.has(item.id) && !item.appliedInRound
          ? { ...item, appliedInRound: roundNo, appliedStage: stage, appliedAt: nowIso }
          : item
      ));
      this.db.prepare('UPDATE sa_workflow_sessions SET user_guidance_json=?, updated=? WHERE work_id=?')
        .run(JSON.stringify(nextList), nowIso, workId);
      return this.db.prepare('SELECT * FROM sa_workflow_sessions WHERE work_id=?').get(workId);
    });
    const session = this.#formatWorkflowSessionRow(updatedRow);
    if (session) this.#emitWorkflowUpdated(session);
    return session;
  }

  #formatHandoffRow(r, { includeArtifacts = true } = {}) {
    if (!r) return null;
    const executorTest = this.#safeJsonParse(r.executor_test_json || 'null', null);
    const priorFailedChecks = this.#safeJsonParse(r.prior_failed_checks_json || '[]', []);
    const userGuidance = this.#safeJsonParse(r.user_guidance_json || '[]', []);
    const executedChecks = this.#safeJsonParse(r.executed_checks_json || '[]', []);
    const failingCases = this.#safeJsonParse(r.failing_cases_json || '[]', []);

    let diffContent = null;
    let verificationOutput = null;
    let enrichedExecTest = executorTest;

    if (includeArtifacts) {
      if (r.diff_artifact_id) {
        const diffArt = this.db.prepare('SELECT content FROM sa_artifacts WHERE id=?').get(r.diff_artifact_id);
        if (diffArt?.content) diffContent = diffArt.content;
      }
      if (!enrichedExecTest && r.executor_test_artifact_id) {
        const testArt = this.db.prepare('SELECT content, metadata_json FROM sa_artifacts WHERE id=?').get(r.executor_test_artifact_id);
        if (testArt) {
          const meta = this.#safeJsonParse(testArt.metadata_json || '{}', {});
          enrichedExecTest = {
            artifactId: r.executor_test_artifact_id,
            ok: meta?.ok === true,
            command: meta?.command || '',
            exitCode: meta?.exitCode ?? null,
            durationMs: meta?.durationMs ?? null,
            output: testArt.content || '',
          };
        }
      }
      if (r.verification_artifact_id) {
        const verArt = this.db.prepare('SELECT content FROM sa_artifacts WHERE id=?').get(r.verification_artifact_id);
        if (verArt?.content) verificationOutput = verArt.content;
      }
    }

    return {
      id: r.id,
      workId: r.work_id,
      runId: r.run_id,
      deliveryId: r.delivery_id ?? null,
      conversationId: r.conversation_id ?? null,
      roundNo: Number(r.round_no || 1),
      originalGoal: r.original_goal,
      acceptanceCriteria: r.acceptance_criteria ?? '',
      baseCommit: r.base_commit ?? null,
      candidateCommit: r.candidate_commit ?? null,
      branch: r.branch ?? null,
      diffArtifactId: r.diff_artifact_id ?? null,
      diffSummary: r.diff_summary ?? null,
      diffContent,
      executorAgentId: r.executor_agent_id ?? null,
      executorTaskId: r.executor_task_id ?? null,
      executorTestArtifactId: r.executor_test_artifact_id ?? null,
      executorTest: enrichedExecTest,
      priorFailedChecks: Array.isArray(priorFailedChecks) ? priorFailedChecks : [],
      priorFeedback: r.prior_feedback ?? null,
      userGuidance: Array.isArray(userGuidance) ? userGuidance : [],
      verifierAgentId: r.verifier_agent_id ?? null,
      verifierTaskId: r.verifier_task_id ?? null,
      verifierWorkspacePath: r.verifier_workspace_path ?? null,
      verifierCheckedOutCommit: r.verifier_checked_out_commit ?? null,
      verdict: r.verdict || 'pending',
      verdictSummary: r.verdict_summary ?? null,
      verdictFeedback: r.verdict_feedback ?? null,
      blockingReason: r.blocking_reason ?? null,
      executedChecks: Array.isArray(executedChecks) ? executedChecks : [],
      failingCases: Array.isArray(failingCases) ? failingCases : [],
      reproEvidence: r.repro_evidence ?? null,
      verificationArtifactId: r.verification_artifact_id ?? null,
      verificationOutput,
      attemptCount: Number(r.attempt_count || 0),
      verifiedAt: r.verified_at ?? null,
      created: r.created,
      updated: r.updated,
    };
  }

  upsertHandoff(input = {}) {
    const { runId, workId } = input;
    if (!runId || typeof runId !== 'string') throw new Error('HANDOFF_RUN_ID_REQUIRED');
    if (!workId || typeof workId !== 'string') throw new Error('HANDOFF_WORK_ID_REQUIRED');
    const nowIso = new Date().toISOString();

    const row = this.transaction(() => {
      const existing = this.db.prepare('SELECT * FROM sa_handoffs WHERE run_id=?').get(runId);
      const id = existing?.id || randomUUID();
      const pick = (key, col) => (input[key] !== undefined ? input[key] : existing?.[col]);
      const pickJson = (key, col, fallback) => (
        input[key] !== undefined ? JSON.stringify(input[key] ?? fallback) : (existing?.[col] ?? JSON.stringify(fallback))
      );
      const values = {
        deliveryId: pick('deliveryId', 'delivery_id') ?? null,
        conversationId: pick('conversationId', 'conversation_id') ?? null,
        roundNo: Number(pick('roundNo', 'round_no') || 1),
        originalGoal: redactSecrets(String(pick('originalGoal', 'original_goal') || '').slice(0, 8000)),
        acceptanceCriteria: redactSecrets(String(pick('acceptanceCriteria', 'acceptance_criteria') || '').slice(0, 8000)),
        baseCommit: pick('baseCommit', 'base_commit') ?? null,
        candidateCommit: pick('candidateCommit', 'candidate_commit') ?? null,
        branch: pick('branch', 'branch') ?? null,
        diffArtifactId: pick('diffArtifactId', 'diff_artifact_id') ?? null,
        diffSummary: pick('diffSummary', 'diff_summary') ?? null,
        executorAgentId: pick('executorAgentId', 'executor_agent_id') ?? null,
        executorTaskId: pick('executorTaskId', 'executor_task_id') ?? null,
        executorTestArtifactId: pick('executorTestArtifactId', 'executor_test_artifact_id') ?? null,
        executorTestJson: pickJson('executorTest', 'executor_test_json', null),
        priorFailedChecksJson: pickJson('priorFailedChecks', 'prior_failed_checks_json', []),
        priorFeedback: pick('priorFeedback', 'prior_feedback') ?? null,
        userGuidanceJson: pickJson('userGuidance', 'user_guidance_json', []),
        verifierAgentId: pick('verifierAgentId', 'verifier_agent_id') ?? null,
        verifierTaskId: pick('verifierTaskId', 'verifier_task_id') ?? null,
        verifierWorkspacePath: pick('verifierWorkspacePath', 'verifier_workspace_path') ?? null,
        verifierCheckedOutCommit: pick('verifierCheckedOutCommit', 'verifier_checked_out_commit') ?? null,
        verdict: pick('verdict', 'verdict') || 'pending',
        verdictSummary: pick('verdictSummary', 'verdict_summary') ?? null,
        verdictFeedback: pick('verdictFeedback', 'verdict_feedback') ?? null,
        blockingReason: pick('blockingReason', 'blocking_reason') ?? null,
        executedChecksJson: pickJson('executedChecks', 'executed_checks_json', []),
        failingCasesJson: pickJson('failingCases', 'failing_cases_json', []),
        reproEvidence: pick('reproEvidence', 'repro_evidence') ?? null,
        verificationArtifactId: pick('verificationArtifactId', 'verification_artifact_id') ?? null,
        attemptCount: Number(pick('attemptCount', 'attempt_count') || 0),
        verifiedAt: pick('verifiedAt', 'verified_at') ?? null,
      };

      if (existing) {
        this.db.prepare(`
          UPDATE sa_handoffs
          SET work_id=?, delivery_id=?, conversation_id=?, round_no=?,
              original_goal=?, acceptance_criteria=?, base_commit=?, candidate_commit=?, branch=?,
              diff_artifact_id=?, diff_summary=?, executor_agent_id=?, executor_task_id=?,
              executor_test_artifact_id=?, executor_test_json=?, prior_failed_checks_json=?,
              prior_feedback=?, user_guidance_json=?, verifier_agent_id=?, verifier_task_id=?,
              verifier_workspace_path=?, verifier_checked_out_commit=?, verdict=?, verdict_summary=?,
              verdict_feedback=?, blocking_reason=?, executed_checks_json=?, failing_cases_json=?,
              repro_evidence=?, verification_artifact_id=?, attempt_count=?, verified_at=?, updated=?
          WHERE id=?
        `).run(
          workId,
          values.deliveryId,
          values.conversationId,
          values.roundNo,
          values.originalGoal,
          values.acceptanceCriteria,
          values.baseCommit,
          values.candidateCommit,
          values.branch,
          values.diffArtifactId,
          values.diffSummary,
          values.executorAgentId,
          values.executorTaskId,
          values.executorTestArtifactId,
          values.executorTestJson,
          values.priorFailedChecksJson,
          values.priorFeedback,
          values.userGuidanceJson,
          values.verifierAgentId,
          values.verifierTaskId,
          values.verifierWorkspacePath,
          values.verifierCheckedOutCommit,
          values.verdict,
          values.verdictSummary,
          values.verdictFeedback,
          values.blockingReason,
          values.executedChecksJson,
          values.failingCasesJson,
          values.reproEvidence,
          values.verificationArtifactId,
          values.attemptCount,
          values.verifiedAt,
          nowIso,
          id,
        );
      } else {
        this.db.prepare(`
          INSERT INTO sa_handoffs(
            id, work_id, run_id, delivery_id, conversation_id, round_no,
            original_goal, acceptance_criteria, base_commit, candidate_commit, branch,
            diff_artifact_id, diff_summary, executor_agent_id, executor_task_id,
            executor_test_artifact_id, executor_test_json, prior_failed_checks_json,
            prior_feedback, user_guidance_json, verifier_agent_id, verifier_task_id,
            verifier_workspace_path, verifier_checked_out_commit, verdict, verdict_summary,
            verdict_feedback, blocking_reason, executed_checks_json, failing_cases_json,
            repro_evidence, verification_artifact_id, attempt_count, verified_at, created, updated
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        `).run(
          id,
          workId,
          runId,
          values.deliveryId,
          values.conversationId,
          values.roundNo,
          values.originalGoal,
          values.acceptanceCriteria,
          values.baseCommit,
          values.candidateCommit,
          values.branch,
          values.diffArtifactId,
          values.diffSummary,
          values.executorAgentId,
          values.executorTaskId,
          values.executorTestArtifactId,
          values.executorTestJson,
          values.priorFailedChecksJson,
          values.priorFeedback,
          values.userGuidanceJson,
          values.verifierAgentId,
          values.verifierTaskId,
          values.verifierWorkspacePath,
          values.verifierCheckedOutCommit,
          values.verdict,
          values.verdictSummary,
          values.verdictFeedback,
          values.blockingReason,
          values.executedChecksJson,
          values.failingCasesJson,
          values.reproEvidence,
          values.verificationArtifactId,
          values.attemptCount,
          values.verifiedAt,
          nowIso,
          nowIso,
        );
      }
      return this.db.prepare('SELECT * FROM sa_handoffs WHERE id=?').get(id);
    });

    const formatted = this.#formatHandoffRow(row, { includeArtifacts: true });
    this.#emit({
      schemaVersion: 1,
      eventId: randomUUID(),
      type: 'handoff.updated',
      conversationId: formatted.conversationId,
      runId: formatted.runId,
      timestamp: nowIso,
      payload: {
        workId: formatted.workId,
        roundNo: formatted.roundNo,
        verdict: formatted.verdict,
        handoff: formatted,
      },
    });
    return formatted;
  }

  getHandoffByRun(runId, { includeArtifacts = true } = {}) {
    if (!runId || typeof runId !== 'string') return null;
    const row = this.db.prepare('SELECT * FROM sa_handoffs WHERE run_id=?').get(runId);
    return this.#formatHandoffRow(row, { includeArtifacts });
  }

  getHandoffByDelivery(deliveryId, { includeArtifacts = true } = {}) {
    if (!deliveryId || typeof deliveryId !== 'string') return null;
    const row = this.db.prepare('SELECT * FROM sa_handoffs WHERE delivery_id=?').get(deliveryId);
    return this.#formatHandoffRow(row, { includeArtifacts });
  }

  listHandoffsForWork(workId, { includeArtifacts = true } = {}) {
    if (!workId || typeof workId !== 'string') return [];
    const rows = this.db
      .prepare('SELECT * FROM sa_handoffs WHERE work_id=? ORDER BY round_no ASC, created ASC, rowid ASC')
      .all(workId);
    return rows.map(r => this.#formatHandoffRow(r, { includeArtifacts }));
  }

  recordDeliveryDecision(deliveryId, { status, feedback = null, followupRunId = null } = {}) {
    if (!['accepted', 'changes_requested'].includes(status)) {
      throw new Error('INVALID_DELIVERY_STATUS');
    }
    const cleanFeedback = feedback !== null && feedback !== undefined
      ? redactSecrets(String(feedback).trim().slice(0, 8000))
      : null;
    if (status === 'changes_requested' && !cleanFeedback) {
      const err = new Error('请填写需要修改的具体缺陷或反馈说明');
      err.code = 'INVALID_ACCEPTANCE_FEEDBACK';
      throw err;
    }
    const nowIso = new Date().toISOString();
    const updatedRow = this.transaction(() => {
      const existing = this.db.prepare('SELECT * FROM sa_deliveries WHERE id=?').get(deliveryId);
      if (!existing) {
        const err = new Error('Delivery not found');
        err.code = 'DELIVERY_NOT_FOUND';
        throw err;
      }
      if (existing.acceptance_status !== 'pending' || existing.followup_run_id) {
        const err = new Error(`该轮交付已完成验收处理（当前状态：${existing.acceptance_status}）`);
        err.code = 'DELIVERY_ALREADY_DECIDED';
        throw err;
      }
      const acceptedAt = status === 'accepted' ? nowIso : existing.accepted_at;
      const nextFollowup = followupRunId ?? existing.followup_run_id;
      const upd = this.db.prepare(`
        UPDATE sa_deliveries
        SET acceptance_status=?,
            acceptance_feedback=?,
            accepted_at=?,
            followup_run_id=?,
            updated=?
        WHERE id=? AND acceptance_status='pending' AND followup_run_id IS NULL
      `).run(status, cleanFeedback, acceptedAt, nextFollowup, nowIso, deliveryId);
      if (upd.changes !== 1) {
        const err = new Error('该轮交付已完成验收处理');
        err.code = 'DELIVERY_ALREADY_DECIDED';
        throw err;
      }
      return this.db.prepare('SELECT * FROM sa_deliveries WHERE id=?').get(deliveryId);
    });

    const enriched = this.#enrichDelivery(this.#formatDeliveryRow(updatedRow));
    this.#emit({
      schemaVersion: 1,
      eventId: randomUUID(),
      type: 'delivery.updated',
      conversationId: enriched.conversationId || this.#resolveRunConversationId(enriched.runId),
      runId: enriched.runId,
      timestamp: nowIso,
      payload: {
        delivery: enriched,
        workId: enriched.workId,
        status: enriched.acceptanceStatus,
        followupRunId: enriched.followupRunId,
      },
    });
    return enriched;
  }

  /**
   * Atomically verifies pending delivery acceptance and unfinished tests/tasks,
   * transitions acceptance_status to 'accepted', and appends confirmation message
   * inside one IMMEDIATE transaction; emits events strictly after COMMIT.
   */
  acceptDeliveryAtomic({ deliveryId, comment = '' } = {}) {
    if (!deliveryId || typeof deliveryId !== 'string') throw new Error('DELIVERY_ID_REQUIRED');
    const cleanComment = comment && String(comment).trim()
      ? redactSecrets(String(comment).trim().slice(0, 8000))
      : null;
    const nowIso = new Date().toISOString();
    const eventBuffer = [];

    const committed = this.transaction(() => {
      const existing = this.db.prepare('SELECT * FROM sa_deliveries WHERE id=?').get(deliveryId);
      if (!existing) {
        const err = new Error('Delivery not found');
        err.code = 'DELIVERY_NOT_FOUND';
        throw err;
      }
      if (existing.acceptance_status !== 'pending' || existing.followup_run_id) {
        const err = new Error(`该轮交付已完成验收处理（当前状态：${existing.acceptance_status}）`);
        err.code = 'DELIVERY_ALREADY_DECIDED';
        throw err;
      }
      const activeTests = this.listActiveTests(existing.run_id);
      if (activeTests.length > 0) {
        const err = new Error(`仍有测试正在运行（${activeTests[0].command || '项目测试'}），请等待测试结束后再验收`);
        err.code = 'DELIVERY_HAS_UNFINISHED_WORK';
        throw err;
      }
      const pendingTaskRow = this.db.prepare(`
        SELECT id, plan_key, spec, state FROM sa_tasks
        WHERE run=? AND state IN ('RUNNING','WAITING_AGENT','CANCEL_REQUESTED','READY','BLOCKED','CREATED','WAITING_APPROVAL')
        ORDER BY rowid LIMIT 1
      `).get(existing.run_id);
      if (pendingTaskRow) {
        let label = pendingTaskRow.plan_key || pendingTaskRow.id;
        try {
          const parsed = JSON.parse(pendingTaskRow.spec || '{}');
          if (parsed?.objective) label = parsed.objective;
        } catch {}
        const err = new Error(`当前交付仍有未结束的子任务（${label}），无法验收通过`);
        err.code = 'DELIVERY_HAS_UNFINISHED_WORK';
        throw err;
      }

      const upd = this.db.prepare(`
        UPDATE sa_deliveries
        SET acceptance_status='accepted',
            acceptance_feedback=?,
            accepted_at=?,
            updated=?
        WHERE id=? AND acceptance_status='pending' AND followup_run_id IS NULL
      `).run(cleanComment, nowIso, nowIso, deliveryId);
      if (upd.changes !== 1) {
        const err = new Error('该轮交付已完成验收处理');
        err.code = 'DELIVERY_ALREADY_DECIDED';
        throw err;
      }

      const updatedRow = this.db.prepare('SELECT * FROM sa_deliveries WHERE id=?').get(deliveryId);
      const formatted = this.#formatDeliveryRow(updatedRow);
      const convId = formatted.conversationId || this.#resolveRunConversationId(formatted.runId);

      const wfExisting = this.db.prepare('SELECT * FROM sa_workflow_sessions WHERE work_id=?').get(formatted.workId);
      let updatedWorkflow = null;
      if (wfExisting) {
        this.db.prepare(`
          UPDATE sa_workflow_sessions
          SET phase='completed',
              owner_role='done',
              owner_label='已完成验收',
              next_step='用户已确认验收通过',
              paused=0,
              pause_reason=NULL,
              blocking_reason=NULL,
              updated=?
          WHERE work_id=?
        `).run(nowIso, formatted.workId);
        updatedWorkflow = this.#formatWorkflowSessionRow(
          this.db.prepare('SELECT * FROM sa_workflow_sessions WHERE work_id=?').get(formatted.workId),
        );
      }

      if (convId) {
        this.addMessage({
          conversationId: convId,
          runId: formatted.runId,
          role: 'assistant',
          content: `✓ 人工验收通过：第 ${formatted.roundNo} 轮交付已确认验收通过${formatted.acceptanceFeedback ? `（意见：${formatted.acceptanceFeedback}）` : ''}。`,
          metadata: {
            kind: 'acceptance_passed',
            workId: formatted.workId,
            deliveryId: formatted.id,
            roundNo: formatted.roundNo,
          },
        }, { eventBuffer });
      }

      return { formatted, convId, updatedWorkflow };
    });

    const enriched = this.#enrichDelivery(committed.formatted);
    for (const evt of eventBuffer) {
      this.#emit(evt);
    }
    if (committed.updatedWorkflow) {
      this.#emitWorkflowUpdated(committed.updatedWorkflow);
    }
    this.#emit({
      schemaVersion: 1,
      eventId: randomUUID(),
      type: 'delivery.updated',
      conversationId: committed.convId,
      runId: enriched.runId,
      timestamp: nowIso,
      payload: {
        delivery: enriched,
        workId: enriched.workId,
        status: enriched.acceptanceStatus,
        followupRunId: enriched.followupRunId,
      },
    });
    return {
      delivery: enriched,
      run: this.getRun(enriched.runId),
    };
  }

  /**
   * Atomically validates that a delivery is still pending, creates ONE follow-up
   * rework run + repair task(s), records user defect feedback, binds followup_run_id,
   * and logs the feedback message inside a single IMMEDIATE transaction.
   * Events are emitted strictly AFTER commit so callers can dispatch safely post-commit.
   */
  createReworkRunForDelivery({ deliveryId, feedback, buildPlan } = {}) {
    if (!deliveryId || typeof deliveryId !== 'string') throw new Error('DELIVERY_ID_REQUIRED');
    const cleanFeedback = redactSecrets(String(feedback ?? '').trim().slice(0, 8000));
    if (!cleanFeedback) {
      const err = new Error('请填写需要修改的具体缺陷或反馈说明');
      err.code = 'INVALID_ACCEPTANCE_FEEDBACK';
      throw err;
    }
    if (typeof buildPlan !== 'function') {
      throw new Error('REWORK_PLAN_BUILDER_REQUIRED');
    }

    const nowIso = new Date().toISOString();
    const eventBuffer = [];

    let committed;
    try {
      committed = this.transaction(() => {
        const existing = this.db.prepare('SELECT * FROM sa_deliveries WHERE id=?').get(deliveryId);
        if (!existing) {
          const err = new Error('Delivery not found');
          err.code = 'DELIVERY_NOT_FOUND';
          throw err;
        }
        if (existing.acceptance_status !== 'pending' || existing.followup_run_id) {
          const err = new Error(`该轮交付已完成验收处理（当前状态：${existing.acceptance_status}）`);
          err.code = 'DELIVERY_ALREADY_DECIDED';
          throw err;
        }

        const sourceRunRow = this.db.prepare('SELECT * FROM sa_runs WHERE id=?').get(existing.run_id);
        if (!sourceRunRow) {
          const err = new Error('Source run not found');
          err.code = 'RUN_NOT_FOUND';
          throw err;
        }

        const workId = (typeof sourceRunRow.work_id === 'string' && sourceRunRow.work_id.trim())
          ? sourceRunRow.work_id.trim()
          : sourceRunRow.id;
        const maxRoundRow = this.db
          .prepare("SELECT MAX(delivery_round) AS max_round FROM sa_runs WHERE COALESCE(NULLIF(TRIM(work_id), ''), id)=?")
          .get(workId);
        const maxRound = Number(maxRoundRow?.max_round || existing.round_no || 1);
        const nextRound = Math.max(Number(existing.round_no || 1) + 1, maxRound + 1);
        const formattedExisting = this.#formatDeliveryRow(existing);
        const convId = formattedExisting.conversationId || this.#resolveRunConversationId(sourceRunRow.id, sourceRunRow);

        const plan = buildPlan({
          delivery: formattedExisting,
          sourceRunRow,
          workId,
          nextRound,
          cleanFeedback,
        });

        const inserted = this.#insertRunWithPlan(sourceRunRow.goal, plan, null, {
          conversation: convId,
          projectRoot: sourceRunRow.project_root ?? null,
          workId,
          parentRunId: sourceRunRow.id,
          deliveryRound: nextRound,
          workflowMode: sourceRunRow.workflow_mode ?? null,
          skipUserMessage: true,
          skipPlanMessage: true,
        }, eventBuffer);

        const upd = this.db.prepare(`
          UPDATE sa_deliveries
          SET acceptance_status='changes_requested',
              acceptance_feedback=?,
              followup_run_id=?,
              updated=?
          WHERE id=? AND acceptance_status='pending' AND followup_run_id IS NULL
        `).run(cleanFeedback, inserted.runId, nowIso, deliveryId);
        if (upd.changes !== 1) {
          const err = new Error('该轮交付已完成验收处理');
          err.code = 'DELIVERY_ALREADY_DECIDED';
          throw err;
        }

        if (convId) {
          this.addMessage({
            conversationId: convId,
            runId: inserted.runId,
            role: 'user',
            content: `【第 ${formattedExisting.roundNo} 轮验收反馈 · 需要修改】${cleanFeedback}`,
            metadata: {
              kind: 'acceptance_changes_requested',
              workId,
              deliveryId: formattedExisting.id,
              roundNo: formattedExisting.roundNo,
              followupRunId: inserted.runId,
            },
          }, { eventBuffer });
        }

        const updatedDeliveryRow = this.db.prepare('SELECT * FROM sa_deliveries WHERE id=?').get(deliveryId);
        return {
          updatedDelivery: this.#formatDeliveryRow(updatedDeliveryRow),
          convId,
          workId,
          followupRunId: inserted.runId,
          roundNo: nextRound,
          createdTasks: inserted.tasks,
        };
      });
    } catch (err) {
      if (String(err?.code || '').startsWith('SQLITE_CONSTRAINT') && String(err?.message || '').includes('parent_run_id')) {
        const dupErr = new Error('该轮交付已创建后续返工运行，不能重复发起');
        dupErr.code = 'DELIVERY_ALREADY_DECIDED';
        throw dupErr;
      }
      throw err;
    }

    const previousDelivery = this.#enrichDelivery(committed.updatedDelivery);
    this.#emit({
      schemaVersion: 1,
      eventId: randomUUID(),
      type: 'delivery.updated',
      conversationId: committed.convId,
      runId: previousDelivery.runId,
      timestamp: nowIso,
      payload: {
        delivery: previousDelivery,
        workId: committed.workId,
        status: previousDelivery.acceptanceStatus,
        followupRunId: committed.followupRunId,
      },
    });
    for (const evt of eventBuffer) {
      this.#emit(evt);
    }

    return {
      previousDelivery,
      followupRunId: committed.followupRunId,
      followupRun: this.getRun(committed.followupRunId),
      roundNo: committed.roundNo,
      workId: committed.workId,
      createdTasks: committed.createdTasks,
    };
  }

  getRun(runId) {
    const core = this.#loadRunCoreData(runId);
    if (!core) throw new Error('Run not found');
    const { row, tasks, rawApprovals, artifacts, workspaces, activeTests } = core;
    const workId = (typeof row.work_id === 'string' && row.work_id.trim()) ? row.work_id.trim() : row.id;
    const deliveryRound = Number(row.delivery_round || 1);
    const approvals = rawApprovals.map(ap => {
      const ev = resolveApprovalEvidence(ap, { artifacts, workspaces, tasks });
      return {
        ...ap,
        evidence: {
          versionLabel: ev.versionLabel,
          isMergeLike: ev.isMergeLike,
          hasAny: ev.hasAny,
          diff: ev.diff,
          test: ev.test,
          review: ev.review,
          sig: ev.sig,
        },
      };
    });
    const usage = this.getRunUsage(runId);
    const convModes = row.conversation
      ? this.getConversationModes(row.conversation)
      : { runtimeMode: null, interactionMode: null, autopilotMode: null };
    const events = this.replayEvents(runId, 0, 200);
    const messages = row.conversation ? this.listMessages(row.conversation) : [];
    const steers = row.conversation ? this.listSteers(row.conversation, runId) : [];
    const queue = row.conversation ? this.getQueueState(row.conversation) : null;

    const rawDeliveryRow = this.db.prepare('SELECT * FROM sa_deliveries WHERE run_id=?').get(runId);
    const delivery = rawDeliveryRow ? this.#enrichDelivery(this.#formatDeliveryRow(rawDeliveryRow), core) : null;
    const workDeliveries = this.listDeliveriesForWork(workId, { includeEvidence: true });
    const legacyFollowupAudits = this.listLegacyFollowupAudits({ workId });
    const auditByRunId = new Map(legacyFollowupAudits.map(a => [a.runId, a]));
    const roundRows = this.db
      .prepare("SELECT * FROM sa_runs WHERE COALESCE(NULLIF(TRIM(work_id), ''), id)=? ORDER BY delivery_round ASC, created ASC, rowid ASC")
      .all(workId);
    const workDeliveriesByRun = new Map(workDeliveries.map(d => [d.runId, d]));
    const workRounds = roundRows.map(rr => {
      const rrCore = rr.id === runId ? core : this.#loadRunCoreData(rr.id);
      const rrDelivery = workDeliveriesByRun.get(rr.id) || null;
      const rrWs = rrCore?.workspaces?.find(w => w.status === 'INTEGRATED' || w.status === 'COMPLETED') || rrCore?.workspaces?.[0] || null;
      const rrAudit = auditByRunId.get(rr.id) || null;
      return {
        runId: rr.id,
        workId,
        roundNo: Number(rr.delivery_round || 1),
        parentRunId: rr.parent_run_id ?? null,
        originalParentRunId: rrAudit?.originalParentRunId ?? null,
        isLegacyDuplicate: Boolean(rrAudit),
        legacyAudit: rrAudit,
        status: rr.status,
        goal: rr.goal,
        created: rr.created,
        updated: rr.updated,
        primaryTaskId: rrCore?.tasks?.[0]?.taskId ?? null,
        branch: rrDelivery?.branch || rrWs?.branch || null,
        commitSha: rrDelivery?.commitSha || rrWs?.headCommit || null,
        activeTests: rrCore?.activeTests || [],
        waitingItems: this.#buildRoundWaitingItems({
          runId: rr.id,
          tasks: rrCore?.tasks || [],
          rawApprovals: rrCore?.rawApprovals || [],
          activeTests: rrCore?.activeTests || [],
        }),
        delivery: rrDelivery,
      };
    });

    const workflowSession = this.getWorkflowSession(workId);
    const handoff = this.getHandoffByRun(runId, { includeArtifacts: true });
    const workHandoffs = this.listHandoffsForWork(workId, { includeArtifacts: true });

    return {
      runId: row.id,
      workId,
      parentRunId: row.parent_run_id ?? null,
      deliveryRound,
      workflowMode: (() => {
        const raw = row.workflow_mode ?? workflowSession?.mode ?? null;
        return raw === 'agy_codex_accept' ? 'duo' : raw;
      })(),
      goal: row.goal,
      conversationId: row.conversation,
      mentions: JSON.parse(row.mentions_json || '[]'),
      status: row.status,
      budget: JSON.parse(row.budget_json || '{}'),
      projectRoot: row.project_root,
      repairRounds: row.repair_rounds ?? 0,
      created: row.created,
      updated: row.updated,
      tasks,
      messages,
      approvals,
      artifacts,
      workspaces,
      activeTests,
      delivery,
      workDeliveries,
      workRounds,
      workflowSession,
      handoff,
      workHandoffs,
      legacyFollowupAudit: auditByRunId.get(row.id) || null,
      legacyFollowupAudits,
      usage,
      steers,
      queue,
      events,
      runtimeMode: convModes.runtimeMode,
      interactionMode: convModes.interactionMode,
      autopilotMode: convModes.autopilotMode,
    };
  }

  setRunStatus(runId, status) {
    this.db.prepare('UPDATE sa_runs SET status=?, updated=CURRENT_TIMESTAMP WHERE id=?').run(status, runId);
    this.#emit({
      schemaVersion: 1,
      eventId: randomUUID(),
      runId,
      type: 'run.updated',
      timestamp: new Date().toISOString(),
      payload: { status },
    });
  }

  incrementRepairRounds(runId) {
    const row = this.db.prepare('SELECT repair_rounds FROM sa_runs WHERE id=?').get(runId);
    if (!row) throw new Error('Run not found');
    const next = (row.repair_rounds ?? 0) + 1;
    if (next > this.policy.maxRepairRounds) {
      const err = new Error(`Repair round limit reached (${this.policy.maxRepairRounds})`);
      err.code = 'REPAIR_LIMIT_REACHED';
      throw err;
    }
    this.db.prepare('UPDATE sa_runs SET repair_rounds=?, updated=CURRENT_TIMESTAMP WHERE id=?').run(next, runId);
    return next;
  }

  tasks(runId) {
    return this.db.prepare('SELECT id FROM sa_tasks WHERE run=? ORDER BY rowid').all(runId).map(t => this.get(t.id));
  }

  history({ includeEvents = true, includeWorkspaces = true, includeUsage = true } = {}) {
    const convs = this.db.prepare(`
      SELECT id, title, project_root, latest_run_id, manual_title, runtime_mode, interaction_mode,
             autopilot_mode, parent_conversation_id, fork_from_message_id, created, updated
      FROM sa_conversations
      WHERE archived = 0
      ORDER BY updated ASC, rowid ASC
    `).all();
    return convs.map(conv => {
      const latestReq = this.db
        .prepare('SELECT run, state FROM sa_requests WHERE conversation=? ORDER BY rowid DESC LIMIT 1')
        .get(conv.id);
      const runId = conv.latest_run_id || latestReq?.run || null;
      const runRow = runId ? this.db.prepare('SELECT status, project_root, work_id, workflow_mode FROM sa_runs WHERE id=?').get(runId) : null;
      const workflowSession = (runId ? this.getWorkflowSessionByRun(runId) : null)
        || this.getWorkflowSessionByConversation(conv.id);
      const delivery = runId ? this.getDeliveryByRun(runId, { includeEvidence: false }) : null;
      return {
        id: conv.id,
        title: conv.title,
        manualTitle: Boolean(conv.manual_title),
        runtimeMode: conv.runtime_mode && RUNTIME_MODES.includes(conv.runtime_mode) ? conv.runtime_mode : null,
        interactionMode: conv.interaction_mode && INTERACTION_MODES.includes(conv.interaction_mode) ? conv.interaction_mode : null,
        autopilotMode: conv.autopilot_mode === 1 ? true : (conv.autopilot_mode === 0 ? false : null),
        body: conv.title,
        projectRoot: conv.project_root || runRow?.project_root || null,
        runId,
        workId: runRow?.work_id || workflowSession?.workId || null,
        workflowMode: runRow?.workflow_mode || workflowSession?.mode || null,
        workflowSession,
        delivery,
        runStatus: runRow?.status || null,
        plan: runId ? this.tasks(runId) : [],
        events: runId && includeEvents ? this.replayEvents(runId, 0, 200) : [],
        messages: this.listMessages(conv.id),
        approvals: runId ? this.listApprovals(runId) : [],
        workspaces: runId && includeWorkspaces ? this.listWorkspaces(runId) : [],
        usage: runId && includeUsage ? this.getRunUsage(runId) : null,
        state: latestReq?.state || runRow?.status || 'DIRECT',
        parentConversationId: conv.parent_conversation_id || null,
        forkFromMessageId: conv.fork_from_message_id || null,
        forkedFrom: conv.parent_conversation_id
          ? { conversationId: conv.parent_conversation_id, messageId: conv.fork_from_message_id || null }
          : null,
        queue: this.getQueueState(conv.id),
        steers: this.listSteers(conv.id),
        created: conv.created,
        updated: conv.updated,
      };
    });
  }

  #formatQueuedRow(r) {
    return {
      id: r.id,
      conversationId: r.conversation_id,
      runId: r.run_id ?? null,
      position: Number(r.position),
      content: r.content,
      mentions: JSON.parse(r.mentions_json || '[]'),
      directives: JSON.parse(r.directives_json || '{}'),
      executionMode: r.execution_mode || 'step',
      team: JSON.parse(r.team_json || '[]'),
      status: r.status || 'queued',
      created: r.created,
      updated: r.updated,
    };
  }

  #formatSteerRow(r) {
    return {
      id: r.id,
      conversationId: r.conversation_id,
      runId: r.run_id ?? null,
      turnId: r.turn_id ?? null,
      targetKind: r.target_kind || 'coordinator',
      targetAgentId: r.target_agent_id,
      targetAgentName: r.target_agent_name,
      targetTaskId: r.target_task_id ?? null,
      driverKind: r.driver_kind,
      supportsLiveDelivery: Boolean(r.supports_live_delivery),
      content: r.content,
      deliveryStatus: r.delivery_status,
      deliveryDetail: r.delivery_detail ?? null,
      sourceQueueItemId: r.source_queue_item_id ?? null,
      deliveredAt: r.delivered_at ?? null,
      appliedAt: r.applied_at ?? null,
      created: r.created,
      updated: r.updated,
    };
  }

  #reindexQueuedMessages(conversationId) {
    const rows = this.db.prepare(`
      SELECT id FROM sa_queued_messages
      WHERE conversation_id=? AND status='queued'
      ORDER BY position ASC, rowid ASC
    `).all(conversationId);
    const upd = this.db.prepare('UPDATE sa_queued_messages SET position=? WHERE id=?');
    for (let i = 0; i < rows.length; i++) {
      upd.run(i + 1, rows[i].id);
    }
  }

  listQueuedMessages(conversationId) {
    if (!conversationId || typeof conversationId !== 'string') return [];
    return this.db.prepare(`
      SELECT * FROM sa_queued_messages
      WHERE conversation_id=? AND status='queued'
      ORDER BY position ASC, rowid ASC
    `).all(conversationId).map(r => this.#formatQueuedRow(r));
  }

  getQueueState(conversationId) {
    if (!conversationId || typeof conversationId !== 'string') {
      return { conversationId: null, paused: false, pauseReason: null, pauseDetail: null, items: [] };
    }
    const stateRow = this.db
      .prepare('SELECT paused, pause_reason, pause_detail FROM sa_conversation_queue_state WHERE conversation_id=?')
      .get(conversationId);
    return {
      conversationId,
      paused: Boolean(stateRow?.paused),
      pauseReason: stateRow?.pause_reason ?? null,
      pauseDetail: stateRow?.pause_detail ?? null,
      items: this.listQueuedMessages(conversationId),
    };
  }

  enqueueMessage({
    conversationId,
    runId = null,
    content,
    mentions = [],
    directives = {},
    executionMode = 'step',
    team = [],
  } = {}) {
    if (!conversationId || typeof conversationId !== 'string') throw new Error('INVALID_CONVERSATION_ID');
    const clean = redactSecrets(String(content ?? '').trim());
    if (!clean || clean.length > 16000) throw new Error('INVALID_QUEUED_MESSAGE_CONTENT');
    const id = randomUUID();
    const nowIso = new Date().toISOString();
    const safeMentions = redactSecrets(Array.isArray(mentions) ? mentions : []);
    const safeDirectives = redactSecrets(directives && typeof directives === 'object' ? directives : {});
    const safeTeam = Array.isArray(team) ? team.filter(x => typeof x === 'string') : [];
    const safeMode = executionMode === 'agy_codex_accept'
      ? 'duo'
      : (['auto', 'duo'].includes(executionMode) ? executionMode : 'step');

    const result = this.transaction(() => {
      this.upsertConversation({ id: conversationId, title: clean.slice(0, 120), latestRunId: runId });
      const row = this.db.prepare(`
        SELECT COALESCE(MAX(position), 0) AS maxPos
        FROM sa_queued_messages
        WHERE conversation_id=? AND status='queued'
      `).get(conversationId);
      const nextPos = Number(row?.maxPos || 0) + 1;
      this.db.prepare(`
        INSERT INTO sa_queued_messages(
          id, conversation_id, run_id, position, content, mentions_json,
          directives_json, execution_mode, team_json, status, created, updated
        ) VALUES(?,?,?,?,?,?,?,?,?,'queued',?,?)
      `).run(
        id, conversationId, runId, nextPos, clean,
        JSON.stringify(safeMentions), JSON.stringify(safeDirectives),
        safeMode, JSON.stringify(safeTeam), nowIso, nowIso,
      );
      const inserted = this.db.prepare('SELECT * FROM sa_queued_messages WHERE id=?').get(id);
      return {
        item: this.#formatQueuedRow(inserted),
        queue: this.getQueueState(conversationId),
      };
    });

    this.#emit({
      schemaVersion: 1,
      eventId: randomUUID(),
      type: 'queue.updated',
      conversationId,
      runId,
      timestamp: nowIso,
      payload: result.queue,
    });
    return result;
  }

  updateQueuedMessage(conversationId, itemId, content) {
    if (!conversationId || typeof conversationId !== 'string') throw new Error('INVALID_CONVERSATION_ID');
    if (!itemId || typeof itemId !== 'string') throw new Error('QUEUE_ITEM_NOT_FOUND');
    const clean = redactSecrets(String(content ?? '').trim());
    if (!clean || clean.length > 16000) throw new Error('INVALID_QUEUED_MESSAGE_CONTENT');
    const nowIso = new Date().toISOString();

    const result = this.transaction(() => {
      const info = this.db.prepare(`
        UPDATE sa_queued_messages
        SET content=?, updated=?
        WHERE id=? AND conversation_id=? AND status='queued'
      `).run(clean, nowIso, itemId, conversationId);
      if (!info.changes) {
        const err = new Error('Queued message not found');
        err.code = 'QUEUE_ITEM_NOT_FOUND';
        throw err;
      }
      const row = this.db.prepare('SELECT * FROM sa_queued_messages WHERE id=?').get(itemId);
      return {
        item: this.#formatQueuedRow(row),
        queue: this.getQueueState(conversationId),
      };
    });

    this.#emit({
      schemaVersion: 1,
      eventId: randomUUID(),
      type: 'queue.updated',
      conversationId,
      runId: result.item.runId,
      timestamp: nowIso,
      payload: result.queue,
    });
    return result;
  }

  removeQueuedMessage(conversationId, itemId) {
    if (!conversationId || typeof conversationId !== 'string') throw new Error('INVALID_CONVERSATION_ID');
    if (!itemId || typeof itemId !== 'string') throw new Error('QUEUE_ITEM_NOT_FOUND');
    const nowIso = new Date().toISOString();

    const queue = this.transaction(() => {
      const info = this.db
        .prepare("DELETE FROM sa_queued_messages WHERE id=? AND conversation_id=? AND status='queued'")
        .run(itemId, conversationId);
      if (!info.changes) {
        const err = new Error('Queued message not found');
        err.code = 'QUEUE_ITEM_NOT_FOUND';
        throw err;
      }
      this.#reindexQueuedMessages(conversationId);
      return this.getQueueState(conversationId);
    });

    this.#emit({
      schemaVersion: 1,
      eventId: randomUUID(),
      type: 'queue.updated',
      conversationId,
      runId: null,
      timestamp: nowIso,
      payload: queue,
    });
    return { removed: true, queue };
  }

  reorderQueuedMessage(conversationId, itemId, { direction = null, targetIndex = null } = {}) {
    if (!conversationId || typeof conversationId !== 'string') throw new Error('INVALID_CONVERSATION_ID');
    if (!itemId || typeof itemId !== 'string') throw new Error('QUEUE_ITEM_NOT_FOUND');
    const nowIso = new Date().toISOString();

    const queue = this.transaction(() => {
      const rows = this.db.prepare(`
        SELECT id FROM sa_queued_messages
        WHERE conversation_id=? AND status='queued'
        ORDER BY position ASC, rowid ASC
      `).all(conversationId);
      const idx = rows.findIndex(r => r.id === itemId);
      if (idx === -1) {
        const err = new Error('Queued message not found');
        err.code = 'QUEUE_ITEM_NOT_FOUND';
        throw err;
      }
      let nextIdx = idx;
      if (direction === 'up') nextIdx = Math.max(0, idx - 1);
      else if (direction === 'down') nextIdx = Math.min(rows.length - 1, idx + 1);
      else if (Number.isInteger(targetIndex)) nextIdx = Math.max(0, Math.min(rows.length - 1, targetIndex));

      if (nextIdx !== idx) {
        const [moved] = rows.splice(idx, 1);
        rows.splice(nextIdx, 0, moved);
        const upd = this.db.prepare('UPDATE sa_queued_messages SET position=?, updated=? WHERE id=?');
        for (let i = 0; i < rows.length; i++) {
          upd.run(i + 1, nowIso, rows[i].id);
        }
      }
      return this.getQueueState(conversationId);
    });

    this.#emit({
      schemaVersion: 1,
      eventId: randomUUID(),
      type: 'queue.updated',
      conversationId,
      runId: null,
      timestamp: nowIso,
      payload: queue,
    });
    return { queue };
  }

  setQueuePaused(conversationId, { paused, reason = null, detail = null } = {}) {
    if (!conversationId || typeof conversationId !== 'string') return null;
    const nowIso = new Date().toISOString();
    const pausedInt = paused ? 1 : 0;
    const cleanReason = paused && reason ? String(reason).slice(0, 64) : null;
    const cleanDetail = paused && detail ? redactSecrets(String(detail).slice(0, 500)) : null;

    this.db.prepare(`
      INSERT INTO sa_conversation_queue_state(conversation_id, paused, pause_reason, pause_detail, updated)
      VALUES(?,?,?,?,?)
      ON CONFLICT(conversation_id) DO UPDATE SET
        paused=excluded.paused,
        pause_reason=excluded.pause_reason,
        pause_detail=excluded.pause_detail,
        updated=excluded.updated
    `).run(conversationId, pausedInt, cleanReason, cleanDetail, nowIso);

    const queue = this.getQueueState(conversationId);
    this.#emit({
      schemaVersion: 1,
      eventId: randomUUID(),
      type: 'queue.updated',
      conversationId,
      runId: null,
      timestamp: nowIso,
      payload: queue,
    });
    return queue;
  }

  claimNextQueuedMessage(conversationId) {
    if (!conversationId || typeof conversationId !== 'string') return null;
    const nowIso = new Date().toISOString();
    const res = this.transaction(() => {
      const stateRow = this.db
        .prepare('SELECT paused FROM sa_conversation_queue_state WHERE conversation_id=?')
        .get(conversationId);
      if (stateRow?.paused === 1) return null;

      const nextRow = this.db.prepare(`
        SELECT * FROM sa_queued_messages
        WHERE conversation_id=? AND status='queued'
        ORDER BY position ASC, rowid ASC
        LIMIT 1
      `).get(conversationId);
      if (!nextRow) return null;

      this.db.prepare("UPDATE sa_queued_messages SET status='dispatched', updated=? WHERE id=?")
        .run(nowIso, nextRow.id);
      this.#reindexQueuedMessages(conversationId);
      return {
        item: this.#formatQueuedRow({ ...nextRow, status: 'dispatched', updated: nowIso }),
        queue: this.getQueueState(conversationId),
      };
    });
    if (!res) return null;

    this.#emit({
      schemaVersion: 1,
      eventId: randomUUID(),
      type: 'queue.updated',
      conversationId,
      runId: res.item.runId,
      timestamp: nowIso,
      payload: res.queue,
    });
    return res.item;
  }

  beginPromotingQueuedMessage(conversationId, itemId) {
    if (!conversationId || typeof conversationId !== 'string' || !itemId) return null;
    const nowIso = new Date().toISOString();
    return this.transaction(() => {
      const target = this.db
        .prepare("SELECT * FROM sa_queued_messages WHERE id=? AND conversation_id=? AND status='queued'")
        .get(itemId, conversationId);
      if (!target) return null;
      this.db.prepare("UPDATE sa_queued_messages SET status='promoting', updated=? WHERE id=?")
        .run(nowIso, itemId);
      return this.#formatQueuedRow({ ...target, status: 'promoting', updated: nowIso });
    });
  }

  commitQueuedMessagePromoted(conversationId, itemId) {
    if (!conversationId || typeof conversationId !== 'string' || !itemId) return null;
    const nowIso = new Date().toISOString();
    const res = this.transaction(() => {
      const target = this.db
        .prepare("SELECT * FROM sa_queued_messages WHERE id=? AND conversation_id=? AND status IN ('promoting', 'queued')")
        .get(itemId, conversationId);
      if (!target) return null;
      this.db.prepare("UPDATE sa_queued_messages SET status='promoted', updated=? WHERE id=?")
        .run(nowIso, itemId);
      this.#reindexQueuedMessages(conversationId);
      return {
        item: this.#formatQueuedRow({ ...target, status: 'promoted', updated: nowIso }),
        queue: this.getQueueState(conversationId),
      };
    });
    if (!res) return null;

    this.#emit({
      schemaVersion: 1,
      eventId: randomUUID(),
      type: 'queue.updated',
      conversationId,
      runId: res.item.runId,
      timestamp: nowIso,
      payload: res.queue,
    });
    return res;
  }

  restorePromotedQueuedMessage(conversationId, itemId, originalPosition = null) {
    if (!conversationId || typeof conversationId !== 'string' || !itemId) return null;
    const nowIso = new Date().toISOString();
    const res = this.transaction(() => {
      const row = this.db
        .prepare("SELECT * FROM sa_queued_messages WHERE id=? AND conversation_id=? AND status='promoting'")
        .get(itemId, conversationId);
      if (!row) return null;
      const queuedRows = this.db.prepare(`
        SELECT id FROM sa_queued_messages
        WHERE conversation_id=? AND status='queued'
        ORDER BY position ASC, rowid ASC
      `).all(conversationId);
      const targetPos = Number.isInteger(originalPosition) ? originalPosition : Number(row.position || 1);
      const insertIdx = Math.max(0, Math.min(queuedRows.length, targetPos - 1));
      queuedRows.splice(insertIdx, 0, { id: itemId });
      this.db.prepare("UPDATE sa_queued_messages SET status='queued', updated=? WHERE id=?")
        .run(nowIso, itemId);
      const posUpd = this.db.prepare('UPDATE sa_queued_messages SET position=?, updated=? WHERE id=?');
      for (let i = 0; i < queuedRows.length; i++) {
        posUpd.run(i + 1, nowIso, queuedRows[i].id);
      }
      const restoredRow = this.db.prepare('SELECT * FROM sa_queued_messages WHERE id=?').get(itemId);
      return {
        item: this.#formatQueuedRow(restoredRow),
        queue: this.getQueueState(conversationId),
      };
    });
    if (!res) return null;

    this.#emit({
      schemaVersion: 1,
      eventId: randomUUID(),
      type: 'queue.updated',
      conversationId,
      runId: res.item.runId,
      timestamp: nowIso,
      payload: res.queue,
    });
    return res;
  }

  markQueuedMessagePromoted(conversationId, itemId) {
    const promoted = this.beginPromotingQueuedMessage(conversationId, itemId);
    if (!promoted) return null;
    return this.commitQueuedMessagePromoted(conversationId, itemId)?.item || promoted;
  }

  createSteerRecord({
    conversationId,
    runId = null,
    turnId = null,
    targetKind = 'coordinator',
    targetAgentId,
    targetAgentName,
    targetTaskId = null,
    driverKind,
    supportsLiveDelivery = false,
    content,
    deliveryStatus,
    deliveryDetail = null,
    sourceQueueItemId = null,
    deliveredAt = null,
    appliedAt = null,
  }) {
    if (!conversationId || typeof conversationId !== 'string') throw new Error('INVALID_CONVERSATION_ID');
    const clean = redactSecrets(String(content ?? '').trim());
    if (!clean || clean.length > 16000) throw new Error('INVALID_STEER_CONTENT');
    const id = randomUUID();
    const nowIso = new Date().toISOString();
    const safeDetail = deliveryDetail ? redactSecrets(String(deliveryDetail)) : null;

    this.db.prepare(`
      INSERT INTO sa_steers(
        id, conversation_id, run_id, turn_id, target_kind, target_agent_id, target_agent_name,
        target_task_id, driver_kind, supports_live_delivery, content, delivery_status,
        delivery_detail, source_queue_item_id, delivered_at, applied_at, created, updated
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      id, conversationId, runId, turnId, targetKind, targetAgentId, targetAgentName,
      targetTaskId, driverKind, supportsLiveDelivery ? 1 : 0, clean, deliveryStatus,
      safeDetail, sourceQueueItemId, deliveredAt, appliedAt, nowIso, nowIso,
    );

    const row = this.db.prepare('SELECT * FROM sa_steers WHERE id=?').get(id);
    const steer = this.#formatSteerRow(row);
    const steers = this.listSteers(conversationId);
    this.#emit({
      schemaVersion: 1,
      eventId: randomUUID(),
      type: 'steer.updated',
      conversationId,
      runId,
      timestamp: nowIso,
      payload: { steer, steers },
    });
    return steer;
  }

  updateSteerRecord(steerId, patch = {}) {
    if (!steerId || typeof steerId !== 'string') return null;
    const existing = this.db.prepare('SELECT * FROM sa_steers WHERE id=?').get(steerId);
    if (!existing) return null;
    const nowIso = new Date().toISOString();
    const deliveryStatus = patch.deliveryStatus ?? existing.delivery_status;
    const deliveryDetail = patch.deliveryDetail !== undefined
      ? (patch.deliveryDetail ? redactSecrets(String(patch.deliveryDetail)) : null)
      : existing.delivery_detail;
    const deliveredAt = patch.deliveredAt !== undefined ? patch.deliveredAt : existing.delivered_at;
    const appliedAt = patch.appliedAt !== undefined ? patch.appliedAt : existing.applied_at;
    const runId = patch.runId !== undefined ? patch.runId : existing.run_id;
    const targetTaskId = patch.targetTaskId !== undefined ? patch.targetTaskId : existing.target_task_id;

    this.db.prepare(`
      UPDATE sa_steers
      SET delivery_status=?, delivery_detail=?, delivered_at=?, applied_at=?, run_id=?, target_task_id=?, updated=?
      WHERE id=?
    `).run(deliveryStatus, deliveryDetail, deliveredAt, appliedAt, runId, targetTaskId, nowIso, steerId);

    const updated = this.#formatSteerRow(this.db.prepare('SELECT * FROM sa_steers WHERE id=?').get(steerId));
    const steers = this.listSteers(updated.conversationId);
    this.#emit({
      schemaVersion: 1,
      eventId: randomUUID(),
      type: 'steer.updated',
      conversationId: updated.conversationId,
      runId: updated.runId,
      timestamp: nowIso,
      payload: { steer: updated, steers },
    });
    return updated;
  }

  deleteSteerRecord(steerId) {
    if (!steerId || typeof steerId !== 'string') return false;
    const existing = this.db.prepare('SELECT * FROM sa_steers WHERE id=?').get(steerId);
    if (!existing) return false;
    const nowIso = new Date().toISOString();
    this.db.prepare('DELETE FROM sa_steers WHERE id=?').run(steerId);
    const steers = this.listSteers(existing.conversation_id);
    this.#emit({
      schemaVersion: 1,
      eventId: randomUUID(),
      type: 'steer.updated',
      conversationId: existing.conversation_id,
      runId: existing.run_id ?? null,
      timestamp: nowIso,
      payload: { steer: steers.at(-1) || null, steers },
    });
    return true;
  }

  addConfirmedSteerMessage(steer) {
    if (!steer || !steer.conversationId || !steer.id) return null;
    const existingUserMsgs = this.db.prepare(`
      SELECT metadata_json FROM sa_messages
      WHERE conversation_id=? AND role='user'
    `).all(steer.conversationId);
    for (const row of existingUserMsgs) {
      try {
        const meta = JSON.parse(row.metadata_json || '{}');
        if (meta?.kind === 'steer' && meta?.steerId === steer.id) {
          return null;
        }
      } catch {}
    }
    return this.addMessage({
      conversationId: steer.conversationId,
      runId: steer.runId ?? null,
      role: 'user',
      content: steer.content,
      metadata: {
        kind: 'steer',
        steerId: steer.id,
        targetAgentId: steer.targetAgentId,
        targetAgentName: steer.targetAgentName,
        driverKind: steer.driverKind,
        supportsLiveDelivery: Boolean(steer.supportsLiveDelivery),
        deliveryStatus: steer.deliveryStatus,
        targetRunId: steer.runId ?? null,
      },
    });
  }

  listSteers(conversationId, runId = null) {
    if (!conversationId || typeof conversationId !== 'string') return [];
    const rows = runId
      ? this.db.prepare('SELECT * FROM sa_steers WHERE conversation_id=? AND run_id=? ORDER BY created ASC, rowid ASC').all(conversationId, runId)
      : this.db.prepare('SELECT * FROM sa_steers WHERE conversation_id=? ORDER BY created ASC, rowid ASC').all(conversationId);
    return rows.map(r => this.#formatSteerRow(r));
  }

  hasPendingSteersForRun(runId) {
    if (!runId || typeof runId !== 'string') return false;
    const row = this.db
      .prepare("SELECT count(*) AS n FROM sa_steers WHERE run_id=? AND delivery_status='queued_for_checkpoint' AND applied_at IS NULL")
      .get(runId);
    return (row?.n || 0) > 0;
  }

  claimPendingSteersForRun(runId, detail = '检查点已领取，正在向驱动投递引导…') {
    if (!runId || typeof runId !== 'string') return [];
    const nowIso = new Date().toISOString();
    const safeDetail = redactSecrets(String(detail));
    const res = this.transaction(() => {
      const pending = this.db.prepare(`
        SELECT * FROM sa_steers
        WHERE run_id=? AND delivery_status='queued_for_checkpoint' AND applied_at IS NULL
        ORDER BY created ASC, rowid ASC
      `).all(runId);
      if (!pending.length) return null;
      const upd = this.db.prepare(`
        UPDATE sa_steers
        SET delivery_status='delivering',
            delivery_detail=?,
            updated=?
        WHERE id=?
      `);
      for (const row of pending) {
        upd.run(safeDetail, nowIso, row.id);
      }
      const conversationId = pending[0].conversation_id;
      const claimed = pending.map(r => this.#formatSteerRow({
        ...r,
        delivery_status: 'delivering',
        delivery_detail: safeDetail,
        updated: nowIso,
      }));
      return { conversationId, claimed, steers: this.listSteers(conversationId) };
    });
    if (!res) return [];

    this.#emit({
      schemaVersion: 1,
      eventId: randomUUID(),
      type: 'steer.updated',
      conversationId: res.conversationId,
      runId,
      timestamp: nowIso,
      payload: { steer: res.claimed.at(-1), steers: res.steers },
    });
    return res.claimed;
  }

  finalizeClaimedSteers(steerIds = [], {
    deliveryStatus,
    deliveryDetail = null,
    deliveredAt = undefined,
    appliedAt = undefined,
  } = {}) {
    const ids = Array.isArray(steerIds) ? steerIds.filter(id => typeof id === 'string' && id) : [];
    if (!ids.length || !deliveryStatus) return [];
    const nowIso = new Date().toISOString();
    const safeDetail = deliveryDetail !== undefined
      ? (deliveryDetail ? redactSecrets(String(deliveryDetail)) : null)
      : undefined;

    const res = this.transaction(() => {
      const selectStmt = this.db.prepare("SELECT * FROM sa_steers WHERE id=? AND delivery_status='delivering'");
      const updStmt = this.db.prepare(`
        UPDATE sa_steers
        SET delivery_status=?, delivery_detail=?, delivered_at=?, applied_at=?, updated=?
        WHERE id=?
      `);
      const updatedList = [];
      const convIds = new Set();
      for (const id of ids) {
        const existing = selectStmt.get(id);
        if (!existing) continue;
        const nextDetail = safeDetail !== undefined ? safeDetail : existing.delivery_detail;
        const nextDeliveredAt = deliveredAt !== undefined ? deliveredAt : existing.delivered_at;
        const nextAppliedAt = appliedAt !== undefined ? appliedAt : existing.applied_at;
        updStmt.run(deliveryStatus, nextDetail, nextDeliveredAt, nextAppliedAt, nowIso, id);
        const formatted = this.#formatSteerRow(this.db.prepare('SELECT * FROM sa_steers WHERE id=?').get(id));
        updatedList.push(formatted);
        convIds.add(formatted.conversationId);
      }
      if (!updatedList.length) return null;
      return { updatedList, convIds: [...convIds] };
    });
    if (!res) return [];

    for (const convId of res.convIds) {
      const steers = this.listSteers(convId);
      const lastForConv = [...res.updatedList].reverse().find(s => s.conversationId === convId) || steers.at(-1) || null;
      this.#emit({
        schemaVersion: 1,
        eventId: randomUUID(),
        type: 'steer.updated',
        conversationId: convId,
        runId: lastForConv?.runId ?? null,
        timestamp: nowIso,
        payload: { steer: lastForConv, steers },
      });
    }
    return res.updatedList;
  }

  markCheckpointSteersAppliedForWorkflow({
    conversationId,
    workId,
    roundNo = null,
    stage = null,
    targetAgentId = null,
    targetAgentName = null,
  } = {}) {
    if (!conversationId || typeof conversationId !== 'string' || !workId || typeof workId !== 'string') {
      return [];
    }
    const nowIso = new Date().toISOString();
    const isLeadStage = stage === 'verifying' || stage === 'lead_reviewing' || stage === 'lead_planning';
    const actorLabel = targetAgentName || (isLeadStage ? '主导者' : '施工方');
    const detail = redactSecrets(
      `已送达给 ${actorLabel}${roundNo ? `（第 ${roundNo} 轮${isLeadStage ? '检查' : '施工'}检查点）` : ''}`,
    );
    const agentFilter = typeof targetAgentId === 'string' && targetAgentId.trim() ? targetAgentId.trim() : null;

    const res = this.transaction(() => {
      const pending = this.db.prepare(`
        SELECT s.*
        FROM sa_steers s
        WHERE s.conversation_id=?
          AND s.delivery_status='queued_for_checkpoint'
          AND s.applied_at IS NULL
          AND (? IS NULL OR s.target_agent_id IS NULL OR s.target_agent_id = ? OR s.target_agent_id = 'super-agent')
          AND (
            s.run_id IS NULL
            OR s.run_id = ?
            OR s.run_id IN (SELECT id FROM sa_runs WHERE id=? OR work_id=?)
          )
        ORDER BY s.created ASC, s.rowid ASC
      `).all(conversationId, agentFilter, agentFilter, workId, workId, workId);
      if (!pending.length) return null;

      const upd = this.db.prepare(`
        UPDATE sa_steers
        SET delivery_status='applied',
            delivery_detail=?,
            delivered_at=?,
            applied_at=?,
            updated=?
        WHERE id=?
      `);
      const updated = [];
      for (const row of pending) {
        upd.run(detail, nowIso, nowIso, nowIso, row.id);
        updated.push(this.#formatSteerRow(this.db.prepare('SELECT * FROM sa_steers WHERE id=?').get(row.id)));
      }
      return { updated, steers: this.listSteers(conversationId) };
    });
    if (!res) return [];

    const latest = res.updated.at(-1) || null;
    this.#emit({
      schemaVersion: 1,
      eventId: randomUUID(),
      type: 'steer.updated',
      conversationId,
      runId: latest?.runId ?? null,
      timestamp: nowIso,
      payload: { steer: latest, steers: res.steers },
    });
    return res.updated;
  }

  cancelPendingSteersForRun(runId, detail = '目标运行已手动停止，未投递的引导已终止') {
    if (!runId || typeof runId !== 'string') return 0;
    const nowIso = new Date().toISOString();
    const safeDetail = redactSecrets(String(detail));
    const res = this.transaction(() => {
      const pending = this.db.prepare(`
        SELECT id, conversation_id FROM sa_steers
        WHERE run_id=? AND delivery_status='queued_for_checkpoint' AND applied_at IS NULL
      `).all(runId);
      if (!pending.length) return null;
      const upd = this.db.prepare(`
        UPDATE sa_steers
        SET delivery_status='cancelled', delivery_detail=?, updated=?
        WHERE id=?
      `);
      for (const row of pending) upd.run(safeDetail, nowIso, row.id);
      const convIds = [...new Set(pending.map(r => r.conversation_id))];
      return { count: pending.length, convIds };
    });
    if (!res) return 0;

    for (const convId of res.convIds) {
      const steers = this.listSteers(convId);
      this.#emit({
        schemaVersion: 1,
        eventId: randomUUID(),
        type: 'steer.updated',
        conversationId: convId,
        runId,
        timestamp: nowIso,
        payload: { steer: steers.at(-1) || null, steers },
      });
    }
    return res.count;
  }

  /**
   * Authoritative deduplicated task snapshot for workspace view plugins.
   * Attributes every task from its owning run (`sa_runs`) so earlier rounds in the
   * same conversation remain visible after a new round begins, and enforces strict
   * project-root attribution in project scope.
   */
  #queryInChunks(ids, runChunk) {
    if (!Array.isArray(ids) || !ids.length) return [];
    const out = [];
    for (let i = 0; i < ids.length; i += 400) {
      const chunk = ids.slice(i, i + 400);
      const placeholders = chunk.map(() => '?').join(',');
      out.push(...runChunk(placeholders, chunk));
    }
    return out;
  }

  getTaskSnapshot({ projectRoot = null, conversationId = null, scope = null } = {}) {
    const targetProjectRoot = normalizeProjectRootPath(projectRoot);
    const targetConversationId = typeof conversationId === 'string' && conversationId.trim()
      ? conversationId.trim()
      : null;
    const effectiveScope = scope === 'project' || scope === 'conversation' || scope === 'all'
      ? scope
      : (targetConversationId ? 'conversation' : (projectRoot !== null && projectRoot !== undefined ? 'project' : 'all'));

    if (effectiveScope === 'project' && !targetProjectRoot) {
      return {
        generatedAt: new Date().toISOString(),
        projectRoot: null,
        projectName: '',
        conversations: [],
        tasks: [],
        works: [],
      };
    }

    if (effectiveScope === 'conversation' && !targetConversationId) {
      return {
        generatedAt: new Date().toISOString(),
        projectRoot: targetProjectRoot,
        projectName: targetProjectRoot ? path.basename(targetProjectRoot) : '',
        conversations: [],
        tasks: [],
        works: [],
      };
    }

    const convRows = this.db.prepare(`
      SELECT id, title, project_root, latest_run_id, archived, manual_title, created, updated
      FROM sa_conversations
      ORDER BY updated DESC, rowid DESC
    `).all();
    const convById = new Map();
    convRows.forEach((row, idx) => {
      convById.set(row.id, { ...row, _order: idx });
    });

    const runRows = this.db.prepare(`
      SELECT
        r.id,
        r.goal,
        r.conversation AS run_conversation,
        r.status,
        r.project_root AS run_project_root,
        r.work_id,
        r.parent_run_id,
        r.delivery_round,
        r.workflow_mode,
        r.created,
        r.updated,
        COALESCE(
          NULLIF(TRIM(r.conversation), ''),
          (SELECT req.conversation FROM sa_requests req WHERE req.run = r.id ORDER BY req.rowid DESC LIMIT 1),
          (SELECT c2.id FROM sa_conversations c2 WHERE c2.latest_run_id = r.id ORDER BY c2.rowid DESC LIMIT 1)
        ) AS resolved_conversation_id
      FROM sa_runs r
      ORDER BY COALESCE(r.updated, r.created) DESC, r.rowid DESC
    `).all();

    const matchedEntries = [];
    for (let runIdx = 0; runIdx < runRows.length; runIdx++) {
      const run = runRows[runIdx];
      const resolvedConvId = run.resolved_conversation_id
        ? String(run.resolved_conversation_id).trim()
        : null;
      const conv = resolvedConvId ? (convById.get(resolvedConvId) || null) : null;
      if (conv && Number(conv.archived) === 1) continue;

      const rawRunProjectRoot = typeof run.run_project_root === 'string' && run.run_project_root.trim()
        ? run.run_project_root.trim()
        : null;
      const normRunProjectRoot = normalizeProjectRootPath(rawRunProjectRoot);

      if (effectiveScope === 'project') {
        if (!normRunProjectRoot || normRunProjectRoot !== targetProjectRoot) continue;
      } else if (effectiveScope === 'conversation') {
        if (!resolvedConvId || resolvedConvId !== targetConversationId) continue;
        if (targetProjectRoot && (!normRunProjectRoot || normRunProjectRoot !== targetProjectRoot)) continue;
      }

      matchedEntries.push({ run, runIdx, resolvedConvId, conv, rawRunProjectRoot, normRunProjectRoot });
    }

    const matchedRunIds = matchedEntries.map(e => e.run.id);

    // Batch-load all dependent tables for matched runs (eliminates N+1 per-run SQLite roundtrips).
    const rawTaskRows = this.#queryInChunks(matchedRunIds, (ph, ids) =>
      this.db.prepare(`SELECT * FROM sa_tasks WHERE run IN (${ph}) ORDER BY rowid`).all(...ids)
    );
    const taskIds = rawTaskRows.map(r => r.id);
    const runningTaskIds = rawTaskRows
      .filter(r => ['RUNNING', 'CANCEL_REQUESTED', 'WAITING_AGENT', 'WAITING_APPROVAL'].includes(r.state))
      .map(r => r.id);

    const attemptByTaskId = new Map();
    for (const row of this.#queryInChunks(taskIds, (ph, ids) =>
      this.db.prepare(
        `SELECT id, task, attempt_no, session, state, started, ended FROM sa_attempts WHERE task IN (${ph}) ORDER BY attempt_no DESC, rowid DESC`
      ).all(...ids)
    )) {
      if (!attemptByTaskId.has(row.task)) attemptByTaskId.set(row.task, row);
    }

    const latestToolByTaskId = new Map();
    for (const row of this.#queryInChunks(runningTaskIds, (ph, ids) =>
      this.db.prepare(
        `SELECT task, type, payload FROM sa_events WHERE task IN (${ph}) AND type IN ('tool.started','tool.finished') ORDER BY seq DESC`
      ).all(...ids)
    )) {
      if (latestToolByTaskId.has(row.task)) continue;
      let toolName = null;
      if (row.type === 'tool.started') {
        try { toolName = JSON.parse(row.payload).toolName || null; } catch {}
      }
      latestToolByTaskId.set(row.task, toolName);
    }

    const tasksByRunId = new Map();
    for (const r of rawTaskRows) {
      const spec = this.#safeJsonParse(r.spec, {});
      const attempt = attemptByTaskId.get(r.id) || null;
      const tObj = {
        ...spec,
        taskId: r.id,
        runId: r.run,
        planKey: r.plan_key,
        state: r.state,
        acceptanceState: r.acceptance_state || 'pending',
        parentId: r.parent_id ?? null,
        roleId: r.role_id ?? spec.roleId ?? null,
        kind: r.kind || spec.kind || 'execute',
        workspaceId: r.workspace_id ?? null,
        depth: r.depth ?? 1,
        retryCount: r.retry_count ?? 0,
        maxRetries: r.max_retries ?? this.policy.maxRetriesPerTask,
        version: r.version ?? 1,
        waitingReason: r.waiting_reason ?? null,
        result: r.result,
        sessionRef: attempt?.session ?? null,
        attemptId: attempt?.id ?? null,
        attemptNo: attempt?.attempt_no ?? 0,
        startedAt: attempt?.started ?? null,
        endedAt: attempt?.ended ?? null,
        created: r.created ?? null,
        updated: r.updated ?? null,
        latestTool: latestToolByTaskId.get(r.id) ?? null,
      };
      const list = tasksByRunId.get(r.run) || [];
      list.push(tObj);
      tasksByRunId.set(r.run, list);
    }

    const rawApprovalsByRunId = new Map();
    const pendingApprovalsByRunId = new Map();
    for (const r of this.#queryInChunks(matchedRunIds, (ph, ids) =>
      this.db.prepare(`SELECT * FROM sa_approvals WHERE run_id IN (${ph}) ORDER BY rowid`).all(...ids)
    )) {
      const ap = {
        id: r.id,
        runId: r.run_id,
        taskId: r.task_id,
        attemptId: r.attempt_id,
        kind: r.kind,
        title: r.title,
        description: r.description,
        actionDigest: r.action_digest,
        payload: this.#safeJsonParse(r.payload_json || '{}', {}),
        decision: r.decision,
        expiresAt: r.expires_at,
        created: r.created,
        resolvedAt: r.resolved_at,
      };
      const allList = rawApprovalsByRunId.get(ap.runId) || [];
      allList.push(ap);
      rawApprovalsByRunId.set(ap.runId, allList);
      if (ap.decision === 'pending') {
        const pendList = pendingApprovalsByRunId.get(ap.runId) || [];
        pendList.push(ap);
        pendingApprovalsByRunId.set(ap.runId, pendList);
      }
    }

    const workspacesByRunId = new Map();
    for (const r of this.#queryInChunks(matchedRunIds, (ph, ids) =>
      this.db.prepare(`SELECT * FROM sa_workspaces WHERE run_id IN (${ph}) ORDER BY rowid`).all(...ids)
    )) {
      const ws = {
        id: r.id,
        runId: r.run_id,
        taskId: r.task_id,
        projectRoot: r.project_root,
        rootPath: r.root_path,
        branch: r.branch,
        baseCommit: r.base_commit,
        headCommit: r.head_commit,
        status: r.status,
        diffSummary: r.diff_summary,
        conflicts: this.#safeJsonParse(r.conflicts_json || '[]', []),
        created: r.created,
      };
      const list = workspacesByRunId.get(ws.runId) || [];
      list.push(ws);
      workspacesByRunId.set(ws.runId, list);
    }

    const usageByRunId = new Map();
    for (const r of this.#queryInChunks(matchedRunIds, (ph, ids) =>
      this.db.prepare(`SELECT run_id, total_tokens, cost_usd FROM sa_usage WHERE run_id IN (${ph}) ORDER BY rowid`).all(...ids)
    )) {
      let cur = usageByRunId.get(r.run_id);
      if (!cur) {
        cur = { totalTokens: 0, hasKnownTokens: false, costUsd: 0, hasKnownCost: false, hasUnknown: false };
        usageByRunId.set(r.run_id, cur);
      }
      if (typeof r.total_tokens === 'number') { cur.totalTokens += r.total_tokens; cur.hasKnownTokens = true; }
      else cur.hasUnknown = true;
      if (typeof r.cost_usd === 'number') { cur.costUsd += r.cost_usd; cur.hasKnownCost = true; }
      else cur.hasUnknown = true;
    }

    const deliveryRowByRunId = new Map();
    for (const r of this.#queryInChunks(matchedRunIds, (ph, ids) =>
      this.db.prepare(`SELECT * FROM sa_deliveries WHERE run_id IN (${ph})`).all(...ids)
    )) {
      deliveryRowByRunId.set(r.run_id, r);
    }

    const deliveryRunIds = [...deliveryRowByRunId.keys()];
    const artifactsByRunId = new Map();
    for (const r of this.#queryInChunks(deliveryRunIds, (ph, ids) =>
      this.db.prepare(`SELECT * FROM sa_artifacts WHERE run_id IN (${ph}) ORDER BY rowid`).all(...ids)
    )) {
      const art = {
        id: r.id,
        runId: r.run_id,
        taskId: r.task_id,
        attemptId: r.attempt_id,
        kind: r.kind,
        uri: r.uri,
        sha256: r.sha256,
        metadata: this.#safeJsonParse(r.metadata_json || '{}', {}),
        content: r.content,
        created: r.created,
      };
      const list = artifactsByRunId.get(art.runId) || [];
      list.push(art);
      artifactsByRunId.set(art.runId, list);
    }

    const matchedConvMap = new Map();
    const firstMatchedRunByConv = new Map();
    const tasks = [];
    const seenTaskIds = new Set();
    const workGroupMap = new Map();
    const auditByRunId = new Map(this.listLegacyFollowupAudits().map(a => [a.runId, a]));
    const workflowSessionByWorkId = new Map(
      this.db.prepare('SELECT * FROM sa_workflow_sessions').all()
        .map(r => this.#formatWorkflowSessionRow(r))
        .filter(Boolean)
        .map(s => [s.workId, s]),
    );
    const handoffByRunId = new Map();
    const handoffsByWorkId = new Map();
    for (const hRow of this.db.prepare('SELECT * FROM sa_handoffs ORDER BY round_no ASC, created ASC, rowid ASC').all()) {
      const h = this.#formatHandoffRow(hRow, { includeArtifacts: false });
      if (!h) continue;
      handoffByRunId.set(h.runId, h);
      const list = handoffsByWorkId.get(h.workId) || [];
      list.push(h);
      handoffsByWorkId.set(h.workId, list);
    }

    const toApprovalSummary = ap => (ap
      ? {
          id: ap.id,
          kind: ap.kind,
          title: ap.title,
          description: ap.description,
          actionDigest: ap.actionDigest,
          created: ap.created ?? null,
          expiresAt: ap.expiresAt ?? null,
          targetBranch: ap.payload?.targetBranch || null,
          branch: ap.payload?.integrationBranch || ap.payload?.branch || null,
          expectedHeadCommit: ap.payload?.expectedHeadCommit || null,
          hardRedline: Boolean(ap.payload?.hardRedline),
        }
      : null);

    for (const entry of matchedEntries) {
      const { run, runIdx, resolvedConvId, conv, rawRunProjectRoot, normRunProjectRoot } = entry;
      if (resolvedConvId && !firstMatchedRunByConv.has(resolvedConvId)) {
        firstMatchedRunByConv.set(resolvedConvId, run.id);
      }
      const latestRunIdForConv = conv?.latest_run_id
        || (resolvedConvId ? firstMatchedRunByConv.get(resolvedConvId) : null)
        || run.id;
      const isLatestRun = resolvedConvId ? (run.id === latestRunIdForConv) : true;

      const workId = (typeof run.work_id === 'string' && run.work_id.trim()) ? run.work_id.trim() : run.id;
      const deliveryRound = Number(run.delivery_round || 1);
      const parentRunId = run.parent_run_id ?? null;
      const projectName = normRunProjectRoot
        ? path.basename(normRunProjectRoot)
        : (rawRunProjectRoot ? path.basename(rawRunProjectRoot) : '');

      const runTasks = tasksByRunId.get(run.id) || [];
      const rawApprovals = rawApprovalsByRunId.get(run.id) || [];
      const pendingApprovals = pendingApprovalsByRunId.get(run.id) || [];
      const activeTests = this.listActiveTests(run.id);
      const runWorkspaces = workspacesByRunId.get(run.id) || [];
      const primaryWs = runWorkspaces.find(w => w.status === 'INTEGRATED' || w.status === 'COMPLETED') || runWorkspaces[0] || null;
      const wsByTaskId = new Map(runWorkspaces.filter(w => w.taskId).map(w => [w.taskId, w]));

      const rawDeliveryRow = deliveryRowByRunId.get(run.id) || null;
      const runDelivery = rawDeliveryRow
        ? this.#enrichDelivery(this.#formatDeliveryRow(rawDeliveryRow), {
            artifacts: artifactsByRunId.get(run.id) || [],
            workspaces: runWorkspaces,
            tasks: runTasks,
            rawApprovals,
          })
        : null;

      const usageRec = usageByRunId.get(run.id);
      const runUsage = usageRec
        ? {
            totalTokens: usageRec.hasKnownTokens ? usageRec.totalTokens : null,
            costUsd: usageRec.hasKnownCost ? usageRec.costUsd : null,
            hasUnknown: usageRec.hasUnknown,
          }
        : null;

      const waitingItems = this.#buildRoundWaitingItems({
        runId: run.id,
        tasks: runTasks,
        rawApprovals: pendingApprovals,
        activeTests,
      });

      if (resolvedConvId && !matchedConvMap.has(resolvedConvId)) {
        matchedConvMap.set(resolvedConvId, {
          id: resolvedConvId,
          title: conv?.title || run.goal || '未命名会话',
          manualTitle: Boolean(conv?.manual_title),
          projectRoot: rawRunProjectRoot,
          projectName,
          runId: latestRunIdForConv,
          runStatus: run.status || null,
          goal: run.goal || conv?.title || '',
          created: conv?.created || run.created,
          updated: conv?.updated || run.updated || run.created,
          _order: conv ? conv._order : 1000000,
        });
      }

      let wg = workGroupMap.get(workId);
      if (!wg) {
        wg = { workId, rounds: [], minOrder: runIdx };
        workGroupMap.set(workId, wg);
      }
      wg.minOrder = Math.min(wg.minOrder, runIdx);

      const primaryTask = runTasks.find(t => ['repair', 'execute'].includes(t.kind)) || runTasks[0] || null;
      const pendingApSummary = toApprovalSummary(pendingApprovals[0] || null);
      const runAudit = auditByRunId.get(run.id) || null;
      const runHandoff = handoffByRunId.get(run.id) || null;

      wg.rounds.push({
        runId: run.id,
        workId,
        roundNo: deliveryRound,
        parentRunId,
        workflowMode: run.workflow_mode ?? null,
        originalParentRunId: runAudit?.originalParentRunId ?? null,
        isLegacyDuplicate: Boolean(runAudit),
        legacyAudit: runAudit,
        handoff: runHandoff
          ? {
              id: runHandoff.id,
              roundNo: runHandoff.roundNo,
              baseCommit: runHandoff.baseCommit,
              candidateCommit: runHandoff.candidateCommit,
              branch: runHandoff.branch,
              verdict: runHandoff.verdict,
              verdictSummary: runHandoff.verdictSummary,
              verdictFeedback: runHandoff.verdictFeedback,
              blockingReason: runHandoff.blockingReason,
              verifierCheckedOutCommit: runHandoff.verifierCheckedOutCommit,
              executedChecks: runHandoff.executedChecks,
              failingCases: runHandoff.failingCases,
              reproEvidence: runHandoff.reproEvidence,
              attemptCount: runHandoff.attemptCount,
              verifiedAt: runHandoff.verifiedAt,
            }
          : null,
        status: run.status || null,
        goal: run.goal || '',
        created: run.created || null,
        updated: run.updated || null,
        isLatestRun,
        conversationId: resolvedConvId,
        conversationTitle: conv?.title || run.goal || '未关联会话',
        conversationManualTitle: Boolean(conv?.manual_title),
        projectRoot: rawRunProjectRoot,
        projectName,
        branch: runDelivery?.branch || primaryWs?.branch || null,
        usage: runUsage,
        primaryTaskId: primaryTask?.taskId || null,
        tasks: runTasks.map(t => ({
          taskId: t.taskId,
          planKey: t.planKey,
          kind: t.kind,
          state: t.state,
          acceptanceState: t.acceptanceState,
          roleName: t.roleName ?? null,
          agent: t.agent ?? null,
          agentId: t.agentId ?? null,
          objective: t.objective ?? '',
          acceptance: t.acceptance ?? '',
          dependsOn: Array.isArray(t.dependsOn) ? t.dependsOn : [],
          retryCount: t.retryCount ?? 0,
          maxRetries: t.maxRetries ?? this.policy.maxRetriesPerTask,
          version: t.version ?? 1,
          waitingReason: t.waitingReason ?? null,
          latestTool: t.latestTool ?? null,
          startedAt: t.startedAt ?? null,
          endedAt: t.endedAt ?? null,
          created: t.created ?? run.created ?? null,
          updated: t.updated ?? run.updated ?? null,
          branch: wsByTaskId.get(t.taskId)?.branch || primaryWs?.branch || null,
          result: t.result ? String(t.result).slice(0, 600) : null,
        })),
        pendingApproval: pendingApSummary,
        activeTests,
        waitingItems,
        delivery: runDelivery
          ? {
              id: runDelivery.id,
              workId: runDelivery.workId,
              runId: runDelivery.runId,
              roundNo: runDelivery.roundNo,
              title: runDelivery.title,
              summary: runDelivery.summary,
              branch: runDelivery.branch,
              commitSha: runDelivery.commitSha,
              acceptanceStatus: runDelivery.acceptanceStatus,
              acceptanceFeedback: runDelivery.acceptanceFeedback,
              acceptedAt: runDelivery.acceptedAt,
              followupRunId: runDelivery.followupRunId,
              mergeApproval: runDelivery.evidence?.mergeApproval || null,
              hasDiff: Boolean(runDelivery.evidence?.diff),
              hasTest: Boolean(runDelivery.evidence?.test),
              testOk: runDelivery.evidence?.test ? runDelivery.evidence.test.ok : null,
              testCommand: runDelivery.evidence?.test?.command || null,
              hasReview: Boolean(runDelivery.evidence?.review),
            }
          : null,
        _runOrder: runIdx,
      });

      for (const task of runTasks) {
        if (!task?.taskId || seenTaskIds.has(task.taskId)) continue;
        seenTaskIds.add(task.taskId);

        const matchedApproval = pendingApprovals.find(ap => ap.taskId === task.taskId)
          || (task.state === 'WAITING_APPROVAL' ? pendingApprovals.find(ap => !ap.taskId) : null)
          || null;

        tasks.push({
          taskId: task.taskId,
          runId: run.id,
          workId,
          parentRunId,
          deliveryRound,
          runGoal: run.goal || '',
          runStatus: run.status || null,
          runCreated: run.created || null,
          isLatestRun,
          planKey: task.planKey,
          dependsOn: Array.isArray(task.dependsOn) ? task.dependsOn : [],
          retryCount: task.retryCount ?? 0,
          maxRetries: task.maxRetries ?? this.policy.maxRetriesPerTask,
          version: task.version ?? 1,
          conversationId: resolvedConvId,
          conversationTitle: conv?.title || run.goal || '未关联会话',
          conversationManualTitle: Boolean(conv?.manual_title),
          projectRoot: rawRunProjectRoot,
          projectName,
          branch: wsByTaskId.get(task.taskId)?.branch || primaryWs?.branch || null,
          kind: task.kind,
          state: task.state,
          acceptanceState: task.acceptanceState,
          mode: task.mode,
          roleId: task.roleId ?? null,
          roleName: task.roleName ?? null,
          agent: task.agent ?? null,
          agentId: task.agentId ?? null,
          objective: task.objective ?? '',
          acceptance: task.acceptance ?? '',
          waitingReason: task.waitingReason ?? null,
          latestTool: task.latestTool ?? null,
          activeTests,
          result: task.result ? String(task.result).slice(0, 600) : null,
          created: task.created ?? run.created ?? null,
          updated: task.updated ?? run.updated ?? null,
          startedAt: task.startedAt ?? null,
          endedAt: task.endedAt ?? null,
          pendingApproval: toApprovalSummary(matchedApproval),
        });
      }
    }

    const works = [...workGroupMap.values()]
      .sort((a, b) => a.minOrder - b.minOrder)
      .map(wg => {
        const orderedRounds = [...wg.rounds].sort((a, b) => {
          if (a.roundNo !== b.roundNo) return a.roundNo - b.roundNo;
          if (a.isLegacyDuplicate !== b.isLegacyDuplicate) return a.isLegacyDuplicate ? -1 : 1;
          return b._runOrder - a._runOrder;
        }).map(({ _runOrder, ...r }) => r);
        const canonicalRounds = orderedRounds.filter(r => !r.isLegacyDuplicate);
        const latestCanonicalRound = canonicalRounds[canonicalRounds.length - 1] || null;
        const latestRound = latestCanonicalRound || orderedRounds[orderedRounds.length - 1];
        const currentRoundDelivery = latestRound?.delivery || null;
        const latestDelivery = currentRoundDelivery
          || [...canonicalRounds].reverse().find(r => r.delivery)?.delivery
          || [...orderedRounds].reverse().find(r => r.delivery)?.delivery
          || null;
        const hasDelivery = orderedRounds.some(r => Boolean(r.delivery));
        const legacyFollowupAudits = orderedRounds.map(r => r.legacyAudit).filter(Boolean);
        const workflowSession = workflowSessionByWorkId.get(wg.workId) || null;
        const handoffs = handoffsByWorkId.get(wg.workId) || [];
        const workProjectRoot = latestRound?.projectRoot || workflowSession?.projectRoot || null;
        const workProjectName = latestRound?.projectName
          || (workProjectRoot ? path.basename(normalizeProjectRootPath(workProjectRoot) || workProjectRoot) : '');
        return {
          workId: wg.workId,
          conversationId: latestRound?.conversationId || workflowSession?.conversationId || null,
          conversationTitle: latestRound?.conversationTitle || '未关联会话',
          conversationManualTitle: Boolean(latestRound?.conversationManualTitle),
          projectRoot: workProjectRoot,
          projectName: workProjectName,
          branch: currentRoundDelivery?.branch || latestRound?.branch || null,
          usage: latestRound?.usage || null,
          created: orderedRounds[0]?.created || workflowSession?.created || null,
          updated: latestRound?.updated || workflowSession?.updated || latestRound?.created || null,
          goal: orderedRounds[0]?.goal || workflowSession?.originalGoal || latestRound?.goal || '',
          workflowMode: workflowSession?.mode || latestRound?.workflowMode || null,
          workflowSession,
          handoffs,
          latestRunId: latestRound?.runId || wg.workId,
          latestRoundNo: latestRound?.roundNo || 1,
          latestRunStatus: latestRound?.status || null,
          isLatestRun: Boolean(latestRound?.isLatestRun),
          roundCount: canonicalRounds.length || orderedRounds.length,
          legacyDuplicateCount: orderedRounds.length - canonicalRounds.length,
          legacyFollowupAudits,
          hasDelivery,
          currentRoundDelivery,
          latestDelivery,
          pendingApproval: latestRound?.pendingApproval || null,
          activeTests: latestRound?.activeTests || [],
          waitingItems: latestRound?.waitingItems || [],
          rounds: orderedRounds,
        };
      });

    const conversations = [...matchedConvMap.values()]
      .sort((a, b) => a._order - b._order)
      .map(({ _order, ...summary }) => summary);

    return {
      generatedAt: new Date().toISOString(),
      projectRoot: targetProjectRoot,
      projectName: targetProjectRoot ? path.basename(targetProjectRoot) : '',
      conversations,
      tasks,
      works,
    };
  }

  get(id) {
    const row = this.db.prepare('SELECT * FROM sa_tasks WHERE id=?').get(id);
    if (!row) throw new Error('Task not found');
    const running = ['RUNNING', 'CANCEL_REQUESTED', 'WAITING_AGENT', 'WAITING_APPROVAL'].includes(row.state);
    const deltaRows = running
      ? this.db.prepare("SELECT payload FROM sa_events WHERE task=? AND type='message.delta' ORDER BY seq DESC LIMIT 20").all(id)
      : [];
    const activity = deltaRows.length
      ? deltaRows.reverse().map(r => JSON.parse(r.payload).text || '').join('').slice(-4000)
      : undefined;
    let latestTool = null;
    if (running) {
      const lastToolEvt = this.db.prepare(
        "SELECT type, payload FROM sa_events WHERE task=? AND type IN ('tool.started','tool.finished') ORDER BY seq DESC LIMIT 1"
      ).get(id);
      if (lastToolEvt?.type === 'tool.started') {
        try { latestTool = JSON.parse(lastToolEvt.payload).toolName || null; } catch {}
      }
    }
    const latestAttempt = this.db
      .prepare('SELECT id,attempt_no,session,state,started,ended FROM sa_attempts WHERE task=? ORDER BY attempt_no DESC, rowid DESC LIMIT 1')
      .get(id);
    const spec = JSON.parse(row.spec);
    return {
      ...spec,
      taskId: id,
      runId: row.run,
      planKey: row.plan_key,
      state: row.state,
      acceptanceState: row.acceptance_state || 'pending',
      parentId: row.parent_id ?? null,
      roleId: row.role_id ?? spec.roleId ?? null,
      kind: row.kind || spec.kind || 'execute',
      workspaceId: row.workspace_id ?? null,
      depth: row.depth ?? 1,
      retryCount: row.retry_count ?? 0,
      maxRetries: row.max_retries ?? this.policy.maxRetriesPerTask,
      version: row.version ?? 1,
      waitingReason: row.waiting_reason ?? null,
      result: row.result,
      sessionRef: latestAttempt?.session ?? null,
      attemptId: latestAttempt?.id ?? null,
      attemptNo: latestAttempt?.attempt_no ?? 0,
      startedAt: latestAttempt?.started ?? null,
      endedAt: latestAttempt?.ended ?? null,
      created: row.created ?? null,
      updated: row.updated ?? null,
      activity,
      latestTool,
    };
  }

  setAcceptanceState(taskId, acceptanceState) {
    if (!ACCEPTANCE_STATES.includes(acceptanceState)) throw new Error('Invalid acceptance state');
    this.transaction(() => {
      this.db.prepare('UPDATE sa_tasks SET acceptance_state=?, updated=CURRENT_TIMESTAMP WHERE id=?')
        .run(acceptanceState, taskId);
      this.event(taskId, null, 'task.updated', { acceptanceState });
    });
  }

  setTaskWorkspace(taskId, workspaceId) {
    this.db.prepare('UPDATE sa_tasks SET workspace_id=?, updated=CURRENT_TIMESTAMP WHERE id=?').run(workspaceId, taskId);
  }

  transitionTask(taskId, nextState, details = {}) {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT state, version FROM sa_tasks WHERE id=?').get(taskId);
      if (!row) throw new Error('Task not found');
      assertTransition(row.state, nextState);
      this.db.prepare(
        'UPDATE sa_tasks SET state=?, waiting_reason=?, version=version+1, updated=CURRENT_TIMESTAMP WHERE id=?'
      ).run(nextState, details.waitingReason ?? null, taskId);
      this.event(taskId, details.attemptId ?? null, 'task.updated', {
        state: nextState,
        waitingReason: details.waitingReason ?? null,
      });
      return this.get(taskId);
    });
  }

  startAttempt(id, options = {}) {
    const idempotencyKey = options.idempotencyKey ?? null;
    const expectedVersion = options.expectedVersion ?? null;
    const maxConcurrency = options.maxConcurrency ?? this.policy.maxConcurrency;

    return this.transaction(() => {
      // Idempotency check (T04): duplicate dispatch with same key returns existing attempt without spawning a duplicate.
      if (idempotencyKey) {
        const existing = this.db.prepare('SELECT id, task, state FROM sa_attempts WHERE idempotency_key=?').get(idempotencyKey);
        if (existing) {
          if (existing.task !== id) throw new Error('Idempotency key belongs to another task');
          return { attemptId: existing.id, deduplicated: true };
        }
      }

      const task = this.get(id);
      if (expectedVersion !== null && task.version !== expectedVersion) {
        const err = new Error(`Version mismatch: expected ${expectedVersion}, actual ${task.version}`);
        err.code = 'VERSION_CONFLICT';
        throw err;
      }
      if (task.state !== 'READY') {
        const err = new Error(`Task is not ready (current state: ${task.state})`);
        err.code = 'TASK_NOT_READY';
        throw err;
      }

      // Enforce dependency satisfaction from authoritative SQLite rows.
      const incompleteDep = this.db.prepare(`
        SELECT d.depends_on_task_id, t.state
        FROM sa_task_dependencies d
        JOIN sa_tasks t ON t.id = d.depends_on_task_id
        WHERE d.task_id = ? AND t.state != 'SUCCEEDED'
        LIMIT 1
      `).get(id);
      if (incompleteDep) {
        const err = new Error('Task has unsatisfied dependencies');
        err.code = 'DEPENDENCIES_UNSATISFIED';
        throw err;
      }

      // Enforce hard global concurrency limit (T11).
      const activeCount = this.db
        .prepare("SELECT count(*) AS n FROM sa_attempts WHERE state IN ('RUNNING','CANCEL_REQUESTED','WAITING_AGENT')")
        .get().n;
      if (activeCount >= maxConcurrency) {
        const err = new Error(`Concurrency limit (${maxConcurrency}) reached`);
        err.code = 'CONCURRENCY_LIMIT';
        throw err;
      }

      assertTransition(task.state, 'RUNNING');
      const attemptNo = this.db.prepare('SELECT count(*) AS n FROM sa_attempts WHERE task=?').get(id).n + 1;
      const attemptId = randomUUID();
      const nowIso = new Date().toISOString();
      this.db.prepare("UPDATE sa_tasks SET state='RUNNING', waiting_reason=NULL, version=version+1, updated=? WHERE id=?").run(nowIso, id);
      this.db.prepare("INSERT INTO sa_attempts(id,task,attempt_no,state,idempotency_key,started) VALUES(?,?,?,'RUNNING',?,?)")
        .run(attemptId, id, attemptNo, idempotencyKey, nowIso);
      this.event(id, attemptId, 'task.updated', { state: 'RUNNING', attemptNo });
      return { attemptId, attemptNo, deduplicated: false };
    });
  }

  // Backwards-compatible wrapper returning attemptId string.
  start(id, options = {}) {
    return this.startAttempt(id, options).attemptId;
  }

  retryTask(id, options = {}) {
    return this.transaction(() => {
      const task = this.get(id);
      if (options.expectedVersion !== undefined && task.version !== options.expectedVersion) {
        const err = new Error('Version mismatch');
        err.code = 'VERSION_CONFLICT';
        throw err;
      }
      if (!['FAILED', 'INTERRUPTED'].includes(task.state)) {
        const err = new Error(`Cannot retry task in state ${task.state}`);
        err.code = 'TASK_NOT_RETRYABLE';
        throw err;
      }
      if (task.retryCount >= task.maxRetries) {
        const err = new Error(`Retry limit (${task.maxRetries}) reached`);
        err.code = 'RETRY_LIMIT_REACHED';
        throw err;
      }
      assertTransition(task.state, 'READY');
      this.db.prepare(
        "UPDATE sa_tasks SET state='READY', retry_count=retry_count+1, version=version+1, waiting_reason=NULL, updated=CURRENT_TIMESTAMP WHERE id=?"
      ).run(id);
      this.event(id, null, 'task.updated', {
        state: 'READY',
        retryCount: task.retryCount + 1,
        reason: options.reason || 'manual_retry',
      });
      return this.get(id);
    });
  }

  markCancelRequested(taskId, attemptId) {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT state FROM sa_tasks WHERE id=?').get(taskId);
      if (!row) throw new Error('Task not found');
      if (row.state === 'CANCEL_REQUESTED') return this.get(taskId);
      assertTransition(row.state, 'CANCEL_REQUESTED');
      this.db.prepare("UPDATE sa_tasks SET state='CANCEL_REQUESTED', waiting_reason='等待外部 Agent 确认取消', version=version+1, updated=CURRENT_TIMESTAMP WHERE id=?").run(taskId);
      if (attemptId) {
        this.db.prepare("UPDATE sa_attempts SET state='CANCEL_REQUESTED' WHERE id=? AND task=?").run(attemptId, taskId);
      }
      this.event(taskId, attemptId ?? null, 'task.updated', { state: 'CANCEL_REQUESTED' });
      return this.get(taskId);
    });
  }

  cancelPendingTasksForRun(runId) {
    return this.transaction(() => {
      const tasks = this.db.prepare("SELECT id, state FROM sa_tasks WHERE run=? AND state IN ('CREATED','BLOCKED','READY','WAITING_APPROVAL')").all(runId);
      const cancelledIds = [];
      for (const t of tasks) {
        assertTransition(t.state, 'CANCELLED');
        this.db.prepare("UPDATE sa_tasks SET state='CANCELLED', waiting_reason=NULL, version=version+1, updated=CURRENT_TIMESTAMP WHERE id=?").run(t.id);
        this.event(t.id, null, 'task.updated', { state: 'CANCELLED', reason: 'run_cancelled' });
        cancelledIds.push(t.id);
      }
      this.db.prepare("UPDATE sa_approvals SET decision='rejected', resolved_at=CURRENT_TIMESTAMP WHERE run_id=? AND decision='pending'").run(runId);
      return cancelledIds;
    });
  }

  finish(id, attempt, state, result) {
    const nowIso = new Date().toISOString();
    const changed = this.db.prepare(
      "UPDATE sa_attempts SET state=?, ended=? WHERE id=? AND task=? AND state IN ('RUNNING','CANCEL_REQUESTED','WAITING_AGENT')"
    ).run(state, nowIso, attempt, id);
    if (!changed.changes) return false;
    const safeResult = typeof result === 'string' ? redactSecrets(result) : result;
    this.db.prepare(
      'UPDATE sa_tasks SET state=?, result=?, waiting_reason=NULL, version=version+1, updated=CURRENT_TIMESTAMP WHERE id=?'
    ).run(state, safeResult, id);
    this.event(id, attempt, 'task.updated', { state });
    if (state !== 'SUCCEEDED') return true;

    const tasks = this.db.prepare('SELECT * FROM sa_tasks WHERE run=(SELECT run FROM sa_tasks WHERE id=?)').all(id);
    const done = new Set(tasks.filter(t => t.state === 'SUCCEEDED').map(t => t.plan_key));
    for (const row of tasks.filter(t => t.state === 'BLOCKED')) {
      const deps = JSON.parse(row.spec).dependsOn ?? [];
      if (deps.every(key => done.has(key))) {
        this.db.prepare("UPDATE sa_tasks SET state='READY', version=version+1, updated=CURRENT_TIMESTAMP WHERE id=?").run(row.id);
        this.event(row.id, null, 'task.updated', { state: 'READY' });
      }
    }
    return true;
  }

  complete(id, attempt, state, result) {
    return this.transaction(() => this.finish(id, attempt, state, result));
  }

  recordArtifact({ runId, taskId, attemptId = null, kind, uri = null, content = null, metadata = {} }) {
    const id = randomUUID();
    const safeContent = content !== null ? redactSecrets(content) : null;
    const safeMeta = redactSecrets(metadata);
    const sha256 = computeSha256(safeContent ?? safeMeta);
    this.db.prepare(`
      INSERT INTO sa_artifacts(id,run_id,task_id,attempt_id,kind,uri,sha256,metadata_json,content)
      VALUES(?,?,?,?,?,?,?,?,?)
    `).run(id, runId, taskId, attemptId, kind, uri, sha256, JSON.stringify(safeMeta), safeContent);
    this.event(taskId, attemptId, 'artifact.created', { artifactId: id, kind, uri, sha256 }, { runId });
    return { id, runId, taskId, attemptId, kind, uri, sha256, metadata: safeMeta, content: safeContent };
  }

  listArtifacts(runId, taskId = null) {
    const rows = taskId
      ? this.db.prepare('SELECT * FROM sa_artifacts WHERE run_id=? AND task_id=? ORDER BY rowid').all(runId, taskId)
      : this.db.prepare('SELECT * FROM sa_artifacts WHERE run_id=? ORDER BY rowid').all(runId);
    return rows.map(r => ({
      id: r.id,
      runId: r.run_id,
      taskId: r.task_id,
      attemptId: r.attempt_id,
      kind: r.kind,
      uri: r.uri,
      sha256: r.sha256,
      metadata: JSON.parse(r.metadata_json || '{}'),
      content: r.content,
      created: r.created,
    }));
  }

  createApproval({ runId, taskId = null, attemptId = null, kind, title, description, payload = {}, ttlMs = this.policy.approvalTtlMs }) {
    const id = randomUUID();
    const safePayload = redactSecrets(payload);
    const actionDigest = computeActionDigest({ kind, ...safePayload });
    const expiresAt = new Date(Date.now() + ttlMs).toISOString();
    this.db.prepare(`
      INSERT INTO sa_approvals(id,run_id,task_id,attempt_id,kind,title,description,action_digest,payload_json,decision,expires_at)
      VALUES(?,?,?,?,?,?,?,?,?,'pending',?)
    `).run(id, runId, taskId, attemptId, kind, title, description, actionDigest, JSON.stringify(safePayload), expiresAt);
    if (taskId) {
      this.event(taskId, attemptId, 'approval.requested', { approvalId: id, kind, title, actionDigest, expiresAt }, { runId });
    }
    return this.getApproval(id);
  }

  getApproval(id) {
    const r = this.db.prepare('SELECT * FROM sa_approvals WHERE id=?').get(id);
    if (!r) throw new Error('Approval not found');
    return {
      id: r.id,
      runId: r.run_id,
      taskId: r.task_id,
      attemptId: r.attempt_id,
      kind: r.kind,
      title: r.title,
      description: r.description,
      actionDigest: r.action_digest,
      payload: JSON.parse(r.payload_json || '{}'),
      decision: r.decision,
      expiresAt: r.expires_at,
      created: r.created,
      resolvedAt: r.resolved_at,
    };
  }

  listApprovals(runId) {
    return this.db.prepare('SELECT id FROM sa_approvals WHERE run_id=? ORDER BY rowid').all(runId).map(r => this.getApproval(r.id));
  }

  resolveApproval(approvalId, decision, actionDigest) {
    const { storedDecision, rawDecision, grantSession } = normalizeApprovalDecision(decision);
    return this.transaction(() => {
      const approval = this.getApproval(approvalId);
      if (approval.decision !== 'pending') {
        const err = new Error(`Approval already resolved (${approval.decision})`);
        err.code = 'APPROVAL_ALREADY_RESOLVED';
        throw err;
      }
      if (approval.actionDigest !== actionDigest) {
        const err = new Error('Approval actionDigest mismatch: operation parameters changed');
        err.code = 'APPROVAL_DIGEST_MISMATCH';
        throw err;
      }
      if (Date.now() > Date.parse(approval.expiresAt)) {
        this.db.prepare("UPDATE sa_approvals SET decision='expired', resolved_at=CURRENT_TIMESTAMP WHERE id=?").run(approvalId);
        const err = new Error('Approval expired');
        err.code = 'APPROVAL_EXPIRED';
        throw err;
      }
      this.db.prepare('UPDATE sa_approvals SET decision=?, resolved_at=CURRENT_TIMESTAMP WHERE id=?').run(storedDecision, approvalId);
      if (approval.taskId) {
        this.event(approval.taskId, approval.attemptId, 'approval.resolved', {
          approvalId,
          decision: storedDecision,
          rawDecision,
          grantSession,
          actionDigest,
          title: approval.title,
          toolName: approval.payload?.summary || approval.payload?.toolCall?.title || approval.title,
        }, { runId: approval.runId });
      }
      return {
        ...this.getApproval(approvalId),
        rawDecision,
        grantSession,
      };
    });
  }

  cancelPendingApprovalsForTask(taskId, reason = '任务已结束，审批自动关闭') {
    if (!taskId) return 0;
    return this.transaction(() => {
      const rows = this.db.prepare(
        "SELECT id, run_id, attempt_id, title, payload_json FROM sa_approvals WHERE task_id=? AND decision='pending' AND kind='acp_permission'"
      ).all(taskId);
      if (!rows.length) return 0;
      this.db.prepare(
        "UPDATE sa_approvals SET decision='rejected', resolved_at=CURRENT_TIMESTAMP WHERE task_id=? AND decision='pending' AND kind='acp_permission'"
      ).run(taskId);
      for (const r of rows) {
        let payload = {};
        try { payload = JSON.parse(r.payload_json || '{}'); } catch {}
        this.event(taskId, r.attempt_id, 'approval.resolved', {
          approvalId: r.id,
          decision: 'rejected',
          rawDecision: 'cancel',
          reason,
          title: r.title,
          toolName: payload?.summary || r.title,
        }, { runId: r.run_id });
      }
      return rows.length;
    });
  }

  recordWorkspace({ runId, taskId = null, projectRoot, rootPath, branch = null, baseCommit = null, headCommit = null, status = 'READY', diffSummary = null, conflicts = [] }) {
    const id = randomUUID();
    this.db.prepare(`
      INSERT INTO sa_workspaces(id,run_id,task_id,project_root,root_path,branch,base_commit,head_commit,status,diff_summary,conflicts_json)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)
    `).run(id, runId, taskId, projectRoot, rootPath, branch, baseCommit, headCommit, status, diffSummary, JSON.stringify(conflicts));
    if (taskId) this.setTaskWorkspace(taskId, id);
    return this.getWorkspace(id);
  }

  updateWorkspace(id, updates = {}) {
    const current = this.getWorkspace(id);
    this.db.prepare(`
      UPDATE sa_workspaces
      SET head_commit=?, status=?, diff_summary=?, conflicts_json=?
      WHERE id=?
    `).run(
      updates.headCommit !== undefined ? updates.headCommit : current.headCommit,
      updates.status !== undefined ? updates.status : current.status,
      updates.diffSummary !== undefined ? updates.diffSummary : current.diffSummary,
      JSON.stringify(updates.conflicts !== undefined ? updates.conflicts : current.conflicts),
      id,
    );
    return this.getWorkspace(id);
  }

  getWorkspace(id) {
    const r = this.db.prepare('SELECT * FROM sa_workspaces WHERE id=?').get(id);
    if (!r) throw new Error('Workspace not found');
    return {
      id: r.id,
      runId: r.run_id,
      taskId: r.task_id,
      projectRoot: r.project_root,
      rootPath: r.root_path,
      branch: r.branch,
      baseCommit: r.base_commit,
      headCommit: r.head_commit,
      status: r.status,
      diffSummary: r.diff_summary,
      conflicts: JSON.parse(r.conflicts_json || '[]'),
      created: r.created,
    };
  }

  listWorkspaces(runId) {
    return this.db.prepare('SELECT id FROM sa_workspaces WHERE run_id=? ORDER BY rowid').all(runId).map(r => this.getWorkspace(r.id));
  }

  recordUsage({ runId, taskId = null, attemptId = null, agentId = null, inputTokens = null, outputTokens = null, totalTokens = null, costUsd = null, source = 'unavailable', isEstimate = false }) {
    const id = randomUUID();
    this.db.prepare(`
      INSERT INTO sa_usage(id,run_id,task_id,attempt_id,agent_id,input_tokens,output_tokens,total_tokens,cost_usd,source,is_estimate)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      id, runId, taskId, attemptId, agentId,
      inputTokens, outputTokens, totalTokens, costUsd, source, isEstimate ? 1 : 0,
    );
    if (taskId) {
      this.event(taskId, attemptId, 'usage.updated', {
        inputTokens, outputTokens, totalTokens, costUsd, source, isEstimate,
      }, { runId, agentId });
    }
    return { id, runId, taskId, attemptId, agentId, inputTokens, outputTokens, totalTokens, costUsd, source, isEstimate };
  }

  getRunUsage(runId) {
    const rows = this.db.prepare('SELECT * FROM sa_usage WHERE run_id=? ORDER BY rowid').all(runId);
    if (!rows.length) {
      return { totalTokens: null, costUsd: null, hasUnknown: true, entries: [] };
    }
    let knownTokens = 0;
    let hasKnownTokens = false;
    let knownCost = 0;
    let hasKnownCost = false;
    let hasUnknown = false;
    const entries = rows.map(r => {
      if (typeof r.total_tokens === 'number') { knownTokens += r.total_tokens; hasKnownTokens = true; }
      else hasUnknown = true;
      if (typeof r.cost_usd === 'number') { knownCost += r.cost_usd; hasKnownCost = true; }
      else hasUnknown = true;
      return {
        id: r.id,
        taskId: r.task_id,
        attemptId: r.attempt_id,
        agentId: r.agent_id,
        inputTokens: r.input_tokens,
        outputTokens: r.output_tokens,
        totalTokens: r.total_tokens,
        costUsd: r.cost_usd,
        source: r.source,
        isEstimate: Boolean(r.is_estimate),
      };
    });
    return {
      totalTokens: hasKnownTokens ? knownTokens : null,
      costUsd: hasKnownCost ? knownCost : null,
      hasUnknown,
      entries,
    };
  }

  // TDD §9.2 Context Package (isolated per task, redacted, never leaks full chat history).
  buildContextPackage(task) {
    const runRow = this.db.prepare('SELECT project_root FROM sa_runs WHERE id=?').get(task.runId);
    const deps = this.db.prepare('SELECT id, plan_key, result, state FROM sa_tasks WHERE run=?').all(task.runId)
      .filter(row => (task.dependsOn ?? []).includes(row.plan_key))
      .map(row => ({ plan_key: row.plan_key, taskId: row.id, state: row.state, result: row.result }));

    const depTaskIds = new Set(deps.map(d => d.taskId));
    const artifacts = this.listArtifacts(task.runId)
      .filter(a => depTaskIds.has(a.taskId) || (task.artifactIds ?? []).includes(a.id));

    // Prefer the role snapshot frozen at task creation; legacy tasks fall back to the live role.
    const role = task.roleSnapshot
      ?? (task.roleId ? this.getRole(task.roleId, { includeDisabled: true }) : null);
    const instructions = [];
    if (runRow?.project_root) {
      const memPrompt = this.getEffectiveProjectMemoryPrompt(runRow.project_root);
      if (memPrompt) instructions.push(memPrompt);
    }
    if (role?.instructions) instructions.push(role.instructions);
    if (Array.isArray(task.instructions)) instructions.push(...task.instructions);

    // Inject any follow-up instructions queued by Supervisor send_message tool.
    const queuedMsgs = this.db
      .prepare("SELECT payload FROM sa_events WHERE task=? AND type='task.message_queued' ORDER BY seq ASC")
      .all(task.taskId);
    for (const row of queuedMsgs) {
      try {
        const parsed = JSON.parse(row.payload);
        if (parsed?.message) instructions.push(`[主控补充指令] ${parsed.message}`);
      } catch {}
    }

    const constraints = [
      task.mode === 'workspace-write'
        ? '仅在分配的隔离工作空间目录内修改文件，严禁修改工作空间之外的路径或执行 git push。'
        : '只读任务，仅使用提供的上下文与产物，不得修改文件。',
      '仅输出与验收标准相关的清晰工作结果。',
    ];

    const pkg = {
      version: 1,
      taskId: task.taskId,
      planKey: task.planKey || task.id,
      kind: task.kind || 'execute',
      objective: task.objective,
      projectId: runRow?.project_root || 'local-project',
      instructions,
      constraints,
      dependencies: deps,
      artifactRefs: artifacts.map(a => ({ id: a.id, kind: a.kind, uri: a.uri, sha256: a.sha256, content: a.content?.slice(0, 12000) })),
      fileRefs: task.fileRefs ?? [],
      acceptanceCriteria: Array.isArray(task.acceptanceCriteria) ? task.acceptanceCriteria : [task.acceptance],
      allowedTools: task.mode === 'workspace-write' ? ['read', 'write', 'test'] : ['read'],
      policyId: this.policy.id,
      budgetRef: task.runId,
    };
    return redactSecrets(pkg);
  }

  countPendingAttention() {
    const apCount = Number(
      this.db.prepare(`
        SELECT COUNT(DISTINCT COALESCE(NULLIF(TRIM(a.run_id), ''), a.id)) AS cnt
        FROM sa_approvals a
        LEFT JOIN sa_runs r ON r.id = a.run_id
        LEFT JOIN sa_conversations c ON c.id = r.conversation
        WHERE a.decision = 'pending'
          AND COALESCE(c.archived, 0) = 0
      `).get()?.cnt || 0,
    );
    const delCount = Number(
      this.db.prepare(`
        SELECT COUNT(DISTINCT d.id) AS cnt
        FROM sa_deliveries d
        LEFT JOIN sa_runs r ON r.id = d.run_id
        LEFT JOIN sa_conversations c ON c.id = COALESCE(NULLIF(TRIM(d.conversation_id), ''), r.conversation)
        WHERE d.acceptance_status = 'pending'
          AND COALESCE(c.archived, 0) = 0
          AND NOT EXISTS (
            SELECT 1 FROM sa_approvals a WHERE a.run_id = d.run_id AND a.decision = 'pending'
          )
      `).get()?.cnt || 0,
    );
    const failCount = Number(
      this.db.prepare(`
        SELECT COUNT(DISTINCT t.id) AS cnt
        FROM sa_tasks t
        JOIN sa_runs r ON r.id = t.run
        LEFT JOIN sa_conversations c ON c.id = r.conversation
        WHERE t.state IN ('FAILED', 'INTERRUPTED')
          AND COALESCE(c.archived, 0) = 0
          AND r.status NOT IN ('COMPLETED', 'CANCELLED', 'APPROVAL_REJECTED')
      `).get()?.cnt || 0,
    );
    const wfInputCount = Number(
      this.db.prepare(`
        SELECT COUNT(*) AS cnt
        FROM sa_workflow_sessions w
        LEFT JOIN sa_conversations c ON c.id = w.conversation_id
        WHERE w.phase = 'waiting_user_input'
          AND COALESCE(c.archived, 0) = 0
      `).get()?.cnt || 0,
    );
    return apCount + delCount + failCount + wfInputCount;
  }

  /**
   * Cross-conversation full-text search across conversations, messages, tasks, and artifacts (Stage 3).
   * Empty query returns pending approvals/deliveries plus recent active conversations for instant navigation.
   */
  searchWorkspaceContent(query, { projectRoot = null, limit = 30 } = {}) {
    const rawQuery = String(query ?? '').trim().slice(0, 200);
    const cappedLimit = Math.min(60, Math.max(5, Number(limit || 30) || 30));
    const normActiveRoot = normalizeProjectRootPath(projectRoot);
    const tokens = rawQuery
      ? rawQuery.split(/\s+/).map(s => s.trim()).filter(Boolean).slice(0, 6)
      : [];

    const buildSnippet = (rawText, maxLen = 120) => {
      const clean = redactSecrets(String(rawText ?? '').replace(/\s+/g, ' ').trim());
      if (!clean) return '';
      if (!tokens.length || clean.length <= maxLen) return clean.slice(0, maxLen);
      const lower = clean.toLowerCase();
      let firstIdx = -1;
      for (const tok of tokens) {
        const idx = lower.indexOf(tok.toLowerCase());
        if (idx >= 0 && (firstIdx < 0 || idx < firstIdx)) firstIdx = idx;
      }
      if (firstIdx < 0) return clean.slice(0, maxLen);
      const start = Math.max(0, firstIdx - 28);
      const end = Math.min(clean.length, start + maxLen);
      return `${start > 0 ? '…' : ''}${clean.slice(start, end)}${end < clean.length ? '…' : ''}`;
    };

    const escapeLike = s => String(s).replace(/[\\%_]/g, '\\$&');
    const buildLikeAll = colExpr => ({
      sql: tokens.map(() => `LOWER(COALESCE(${colExpr}, '')) LIKE LOWER(?) ESCAPE '\\'`).join(' AND '),
      params: tokens.map(t => `%${escapeLike(t)}%`),
    });

    const isSameProject = rowRoot => {
      if (!normActiveRoot || !rowRoot) return false;
      return normalizeProjectRootPath(rowRoot) === normActiveRoot;
    };

    if (!tokens.length) {
      const items = [];
      const approvals = this.db.prepare(`
        SELECT a.id, a.run_id, a.task_id, a.title, a.description, a.created,
               r.conversation AS conversation_id, COALESCE(c.project_root, r.project_root) AS project_root
        FROM sa_approvals a
        LEFT JOIN sa_runs r ON r.id = a.run_id
        LEFT JOIN sa_conversations c ON c.id = r.conversation
        WHERE a.decision = 'pending'
          AND COALESCE(c.archived, 0) = 0
        ORDER BY a.created DESC
        LIMIT 8
      `).all();
      for (const ap of approvals) {
        items.push({
          kind: 'approval',
          id: ap.id,
          approvalId: ap.id,
          runId: ap.run_id || null,
          taskId: ap.task_id || null,
          conversationId: ap.conversation_id || null,
          title: ap.title || '待人工审批',
          snippet: buildSnippet(ap.description || '点击直达审批卡片'),
          projectRoot: ap.project_root || null,
          timestamp: ap.created || '',
        });
      }

      const deliveries = this.db.prepare(`
        SELECT d.id, d.run_id, d.title, d.summary, d.updated,
               COALESCE(NULLIF(TRIM(d.conversation_id), ''), r.conversation) AS conversation_id,
               COALESCE(c.project_root, r.project_root) AS project_root
        FROM sa_deliveries d
        LEFT JOIN sa_runs r ON r.id = d.run_id
        LEFT JOIN sa_conversations c ON c.id = COALESCE(NULLIF(TRIM(d.conversation_id), ''), r.conversation)
        WHERE d.acceptance_status = 'pending'
          AND COALESCE(c.archived, 0) = 0
          AND NOT EXISTS (SELECT 1 FROM sa_approvals a WHERE a.run_id = d.run_id AND a.decision = 'pending')
        ORDER BY d.updated DESC
        LIMIT 8
      `).all();
      for (const d of deliveries) {
        items.push({
          kind: 'delivery',
          id: d.id,
          deliveryId: d.id,
          runId: d.run_id || null,
          conversationId: d.conversation_id || null,
          title: d.title || '待确认交付',
          snippet: buildSnippet(d.summary || '点击前往交付验收面板'),
          projectRoot: d.project_root || null,
          timestamp: d.updated || '',
        });
      }

      const convs = this.db.prepare(`
        SELECT id, title, project_root, latest_run_id, created, updated
        FROM sa_conversations
        WHERE archived = 0
        ORDER BY COALESCE(updated, created) DESC
        LIMIT 12
      `).all();
      for (const c of convs) {
        items.push({
          kind: 'conversation',
          id: c.id,
          conversationId: c.id,
          runId: c.latest_run_id || null,
          title: c.title || '未命名会话',
          snippet: c.project_root || '最近会话',
          projectRoot: c.project_root || null,
          timestamp: c.updated || c.created || '',
        });
      }

      items.sort((a, b) => {
        const aProj = isSameProject(a.projectRoot) ? 1 : 0;
        const bProj = isSameProject(b.projectRoot) ? 1 : 0;
        if (aProj !== bProj) return bProj - aProj;
        return String(b.timestamp || '').localeCompare(String(a.timestamp || ''));
      });
      return items.slice(0, cappedLimit);
    }

    const perSource = Math.min(20, Math.max(8, Math.ceil(cappedLimit * 0.7)));
    const results = [];

    const convLike = buildLikeAll("(COALESCE(title, '') || ' ' || COALESCE(project_root, ''))");
    const convRows = this.db.prepare(`
      SELECT id, title, project_root, latest_run_id, created, updated
      FROM sa_conversations
      WHERE archived = 0 AND (${convLike.sql})
      ORDER BY COALESCE(updated, created) DESC
      LIMIT ?
    `).all(...convLike.params, perSource);
    for (const c of convRows) {
      results.push({
        kind: 'conversation',
        id: c.id,
        conversationId: c.id,
        runId: c.latest_run_id || null,
        title: c.title || '未命名会话',
        snippet: buildSnippet(c.project_root || c.title || ''),
        projectRoot: c.project_root || null,
        timestamp: c.updated || c.created || '',
      });
    }

    const msgLike = buildLikeAll('m.content');
    const msgRows = this.db.prepare(`
      SELECT m.id, m.conversation_id, m.run_id, m.role, m.content, m.created,
             c.title AS conv_title, c.project_root
      FROM sa_messages m
      JOIN sa_conversations c ON c.id = m.conversation_id
      WHERE COALESCE(c.archived, 0) = 0 AND (${msgLike.sql})
      ORDER BY m.created DESC
      LIMIT ?
    `).all(...msgLike.params, perSource);
    for (const m of msgRows) {
      const roleLabel = m.role === 'user' ? '提问' : '回复';
      results.push({
        kind: 'message',
        id: m.id,
        messageId: m.id,
        conversationId: m.conversation_id,
        runId: m.run_id || null,
        role: m.role,
        title: `${m.conv_title || '会话消息'} · ${roleLabel}`,
        snippet: buildSnippet(m.content),
        projectRoot: m.project_root || null,
        timestamp: m.created || '',
      });
    }

    const taskLike = buildLikeAll("(COALESCE(t.plan_key, '') || ' ' || COALESCE(t.spec, '') || ' ' || COALESCE(t.result, ''))");
    const taskRows = this.db.prepare(`
      SELECT t.id, t.run, t.plan_key, t.spec, t.state, t.result, t.updated, t.created,
             r.conversation AS conversation_id, COALESCE(c.project_root, r.project_root) AS project_root
      FROM sa_tasks t
      JOIN sa_runs r ON r.id = t.run
      LEFT JOIN sa_conversations c ON c.id = r.conversation
      WHERE COALESCE(c.archived, 0) = 0 AND (${taskLike.sql})
      ORDER BY COALESCE(t.updated, t.created) DESC
      LIMIT ?
    `).all(...taskLike.params, perSource);
    for (const t of taskRows) {
      let specObj = {};
      let resultObj = {};
      try { specObj = JSON.parse(t.spec || '{}') || {}; } catch {}
      try { if (t.result) resultObj = JSON.parse(t.result) || {}; } catch {}
      const objText = String(specObj.objective || specObj.title || t.plan_key || '子任务');
      const resText = String(resultObj.summary || resultObj.output || resultObj.error || objText);
      const tokenMatchesResult = tokens.some(tok => resText.toLowerCase().includes(tok.toLowerCase()));
      results.push({
        kind: 'task',
        id: t.id,
        taskId: t.id,
        runId: t.run,
        conversationId: t.conversation_id || null,
        state: t.state,
        title: `[${t.plan_key || t.state}] ${objText.slice(0, 64)}`,
        snippet: buildSnippet(tokenMatchesResult ? resText : objText),
        projectRoot: t.project_root || null,
        timestamp: t.updated || t.created || '',
      });
    }

    const artLike = buildLikeAll("(COALESCE(a.uri, '') || ' ' || COALESCE(a.kind, '') || ' ' || COALESCE(a.content, ''))");
    const artRows = this.db.prepare(`
      SELECT a.id, a.run_id, a.task_id, a.kind, a.uri, a.content, a.created,
             r.conversation AS conversation_id, COALESCE(c.project_root, r.project_root) AS project_root
      FROM sa_artifacts a
      JOIN sa_runs r ON r.id = a.run_id
      LEFT JOIN sa_conversations c ON c.id = r.conversation
      WHERE COALESCE(c.archived, 0) = 0 AND (${artLike.sql})
      ORDER BY a.created DESC
      LIMIT ?
    `).all(...artLike.params, perSource);
    for (const a of artRows) {
      results.push({
        kind: 'artifact',
        id: a.id,
        artifactId: a.id,
        artifactKind: a.kind,
        runId: a.run_id,
        taskId: a.task_id,
        conversationId: a.conversation_id || null,
        title: `${a.kind}${a.uri ? ` · ${a.uri}` : ''}`,
        snippet: buildSnippet(a.content || a.uri || a.kind),
        projectRoot: a.project_root || null,
        timestamp: a.created || '',
      });
    }

    const kindWeight = { conversation: 4, task: 3, message: 2, artifact: 1 };
    results.sort((a, b) => {
      const aProj = isSameProject(a.projectRoot) ? 1 : 0;
      const bProj = isSameProject(b.projectRoot) ? 1 : 0;
      if (aProj !== bProj) return bProj - aProj;
      const kwDiff = (kindWeight[b.kind] || 0) - (kindWeight[a.kind] || 0);
      if (kwDiff !== 0) return kwDiff;
      return String(b.timestamp || '').localeCompare(String(a.timestamp || ''));
    });

    return results.slice(0, cappedLimit);
  }

  /**
   * Reusable Task Templates CRUD (Stage 4). Built-in templates come after custom templates.
   */
  listTaskTemplates() {
    const rows = this.db.prepare(`
      SELECT id, name, description, prompt, role_id, autopilot_mode, tags_json, created, updated
      FROM sa_task_templates
      ORDER BY updated DESC, created DESC
    `).all();
    const custom = rows.map(row => {
      let tags = [];
      try {
        const parsed = JSON.parse(row.tags_json || '[]');
        if (Array.isArray(parsed)) tags = parsed;
      } catch {}
      return {
        id: row.id,
        name: row.name,
        description: row.description || '',
        prompt: row.prompt,
        roleId: row.role_id || '',
        autopilotMode: Boolean(row.autopilot_mode),
        tags,
        builtin: false,
        created: row.created,
        updated: row.updated,
      };
    });
    const builtins = BUILTIN_TASK_TEMPLATES.map(t => ({ ...t, tags: [...t.tags] }));
    return [...custom, ...builtins];
  }

  saveTaskTemplate(raw) {
    const clean = sanitizeTaskTemplate(raw);
    if (clean.id && BUILTIN_TASK_TEMPLATES.some(b => b.id === clean.id)) {
      throw new Error('内置模板不可直接覆盖，请另存为新模板');
    }
    const nowIso = new Date().toISOString();
    const id = clean.id || `tpl-${randomUUID().slice(0, 8)}`;
    const existing = clean.id
      ? this.db.prepare('SELECT id, created FROM sa_task_templates WHERE id=?').get(id)
      : null;
    const created = existing?.created || nowIso;

    this.db.prepare(`
      INSERT INTO sa_task_templates(id, name, description, prompt, role_id, autopilot_mode, tags_json, created, updated)
      VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        description = excluded.description,
        prompt = excluded.prompt,
        role_id = excluded.role_id,
        autopilot_mode = excluded.autopilot_mode,
        tags_json = excluded.tags_json,
        updated = excluded.updated
    `).run(
      id,
      clean.name,
      clean.description,
      clean.prompt,
      clean.roleId || null,
      clean.autopilotMode ? 1 : 0,
      JSON.stringify(clean.tags),
      created,
      nowIso,
    );

    return {
      id,
      name: clean.name,
      description: clean.description,
      prompt: clean.prompt,
      roleId: clean.roleId,
      autopilotMode: clean.autopilotMode,
      tags: clean.tags,
      builtin: false,
      created,
      updated: nowIso,
    };
  }

  deleteTaskTemplate(templateId) {
    const id = String(templateId ?? '').trim();
    if (!id) throw new Error('无效的模板 ID');
    if (BUILTIN_TASK_TEMPLATES.some(b => b.id === id)) {
      throw new Error('内置模板不可删除');
    }
    const res = this.db.prepare('DELETE FROM sa_task_templates WHERE id=?').run(id);
    return { ok: true, deleted: res.changes > 0 };
  }

  // ===== Project Rules & Persistent Memory (P1.2) =====
  listProjectMemory(projectRoot = '') {
    const normRoot = projectRoot ? (normalizeProjectRootPath(projectRoot) || projectRoot.trim()) : '';
    const rows = normRoot
      ? this.db.prepare(`
          SELECT id, project_root, category, title, content, enabled, pinned, created, updated
          FROM sa_project_memory
          WHERE project_root = ? OR project_root = ''
          ORDER BY pinned DESC, updated DESC, created DESC
        `).all(normRoot)
      : this.db.prepare(`
          SELECT id, project_root, category, title, content, enabled, pinned, created, updated
          FROM sa_project_memory
          ORDER BY pinned DESC, updated DESC, created DESC
        `).all();
    return rows.map(r => ({
      id: r.id,
      projectRoot: r.project_root,
      category: r.category,
      title: r.title,
      content: r.content,
      enabled: Boolean(r.enabled),
      pinned: Boolean(r.pinned),
      created: r.created,
      updated: r.updated,
    }));
  }

  saveProjectMemory(raw) {
    const clean = sanitizeMemoryEntry(raw);
    const normRoot = clean.projectRoot
      ? (normalizeProjectRootPath(clean.projectRoot) || clean.projectRoot)
      : '';
    const nowIso = new Date().toISOString();
    const id = clean.id || `mem-${randomUUID().slice(0, 8)}`;
    const existing = clean.id
      ? this.db.prepare('SELECT id, created FROM sa_project_memory WHERE id=?').get(id)
      : null;
    const created = existing?.created || nowIso;

    this.db.prepare(`
      INSERT INTO sa_project_memory(id, project_root, category, title, content, enabled, pinned, created, updated)
      VALUES(?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        project_root = excluded.project_root,
        category = excluded.category,
        title = excluded.title,
        content = excluded.content,
        enabled = excluded.enabled,
        pinned = excluded.pinned,
        updated = excluded.updated
    `).run(
      id,
      normRoot,
      clean.category,
      clean.title,
      clean.content,
      clean.enabled ? 1 : 0,
      clean.pinned ? 1 : 0,
      created,
      nowIso,
    );

    return {
      id,
      projectRoot: normRoot,
      category: clean.category,
      title: clean.title,
      content: clean.content,
      enabled: clean.enabled,
      pinned: clean.pinned,
      created,
      updated: nowIso,
    };
  }

  deleteProjectMemory(memoryId) {
    const id = String(memoryId ?? '').trim();
    if (!id) throw new Error('无效的记忆 ID');
    const res = this.db.prepare('DELETE FROM sa_project_memory WHERE id=?').run(id);
    return { ok: true, deleted: res.changes > 0 };
  }

  toggleProjectMemory(memoryId, enabled) {
    const id = String(memoryId ?? '').trim();
    if (!id) throw new Error('无效的记忆 ID');
    const nowIso = new Date().toISOString();
    const res = this.db.prepare('UPDATE sa_project_memory SET enabled=?, updated=? WHERE id=?')
      .run(enabled ? 1 : 0, nowIso, id);
    if (!res.changes) throw new Error('记忆条目不存在');
    return { ok: true, id, enabled: Boolean(enabled) };
  }

  getEffectiveProjectMemoryPrompt(projectRoot = '') {
    const normRoot = projectRoot ? (normalizeProjectRootPath(projectRoot) || projectRoot.trim()) : '';
    const entries = this.listProjectMemory(normRoot).filter(e => e.enabled);
    const discoveredFiles = normRoot ? discoverProjectInstructionFiles(normRoot) : [];
    return composeProjectMemoryPrompt({ entries, discoveredFiles });
  }

  // ===== Scheduled Autonomous Tasks CRUD (P1.3) =====
  #formatScheduledTaskRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      name: row.name,
      projectRoot: row.project_root || '',
      cronExpr: row.cron_expr,
      prompt: row.prompt,
      roleId: row.role_id || '',
      autopilotMode: Boolean(row.autopilot_mode),
      enabled: Boolean(row.enabled),
      lastRunAt: row.last_run_at || null,
      lastRunStatus: row.last_run_status || null,
      lastRunId: row.last_run_id || null,
      lastError: row.last_error || null,
      nextRunAt: row.next_run_at || null,
      created: row.created,
      updated: row.updated,
    };
  }

  listScheduledTasks({ projectRoot = undefined } = {}) {
    if (typeof projectRoot === 'string' && projectRoot.trim()) {
      const normRoot = normalizeProjectRootPath(projectRoot) || projectRoot.trim();
      const rows = this.db.prepare(`
        SELECT * FROM sa_scheduled_tasks
        WHERE project_root = ? OR project_root = ''
        ORDER BY updated DESC, created DESC
      `).all(normRoot);
      return rows.map(r => this.#formatScheduledTaskRow(r));
    }
    const rows = this.db.prepare(`
      SELECT * FROM sa_scheduled_tasks
      ORDER BY updated DESC, created DESC
    `).all();
    return rows.map(r => this.#formatScheduledTaskRow(r));
  }

  getScheduledTask(taskId) {
    const id = String(taskId ?? '').trim();
    if (!id) return null;
    const row = this.db.prepare('SELECT * FROM sa_scheduled_tasks WHERE id=?').get(id);
    return this.#formatScheduledTaskRow(row);
  }

  saveScheduledTask(raw = {}) {
    if (!raw || typeof raw !== 'object') throw new Error('无效的定时任务数据');
    const name = typeof raw.name === 'string' ? raw.name.trim().replace(/[\r\n\t\x00-\x1f]+/g, ' ').slice(0, 120) : '';
    if (!name) throw new Error('定时任务名称不能为空');
    const cronExpr = typeof raw.cronExpr === 'string' ? raw.cronExpr.trim().slice(0, 120) : '';
    if (!cronExpr) throw new Error('Cron 表达式不能为空');
    const prompt = typeof raw.prompt === 'string' ? raw.prompt.trim().slice(0, 8000) : '';
    if (!prompt) throw new Error('执行指令不能为空');

    const rawRoot = typeof raw.projectRoot === 'string' ? raw.projectRoot.trim() : '';
    const normRoot = rawRoot ? (normalizeProjectRootPath(rawRoot) || rawRoot) : '';
    const roleId = typeof raw.roleId === 'string' && raw.roleId.trim() ? raw.roleId.trim().slice(0, 80) : null;
    const nowIso = new Date().toISOString();
    const id = typeof raw.id === 'string' && raw.id.trim()
      ? raw.id.trim().slice(0, 80)
      : `sched-${randomUUID().slice(0, 8)}`;
    const existing = this.db.prepare('SELECT * FROM sa_scheduled_tasks WHERE id=?').get(id);
    const created = existing?.created || nowIso;

    this.db.prepare(`
      INSERT INTO sa_scheduled_tasks(
        id, name, project_root, cron_expr, prompt, role_id, autopilot_mode, enabled,
        last_run_at, last_run_status, last_run_id, last_error, next_run_at, created, updated
      )
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        project_root = excluded.project_root,
        cron_expr = excluded.cron_expr,
        prompt = excluded.prompt,
        role_id = excluded.role_id,
        autopilot_mode = excluded.autopilot_mode,
        enabled = excluded.enabled,
        next_run_at = COALESCE(excluded.next_run_at, sa_scheduled_tasks.next_run_at),
        updated = excluded.updated
    `).run(
      id,
      name,
      normRoot,
      cronExpr,
      prompt,
      roleId,
      raw.autopilotMode === false ? 0 : 1,
      raw.enabled === false ? 0 : 1,
      existing?.last_run_at || null,
      existing?.last_run_status || null,
      existing?.last_run_id || null,
      existing?.last_error || null,
      raw.nextRunAt ?? existing?.next_run_at ?? null,
      created,
      nowIso,
    );

    return this.getScheduledTask(id);
  }

  recordScheduledTaskRun(taskId, {
    lastRunAt = null,
    lastRunStatus = null,
    lastRunId = null,
    lastError = null,
    nextRunAt = null,
  } = {}) {
    const id = String(taskId ?? '').trim();
    if (!id) return null;
    const nowIso = new Date().toISOString();
    this.db.prepare(`
      UPDATE sa_scheduled_tasks
      SET last_run_at = ?,
          last_run_status = ?,
          last_run_id = ?,
          last_error = ?,
          next_run_at = COALESCE(?, next_run_at),
          updated = ?
      WHERE id = ?
    `).run(lastRunAt, lastRunStatus, lastRunId, lastError, nextRunAt, nowIso, id);
    return this.getScheduledTask(id);
  }

  deleteScheduledTask(taskId) {
    const id = String(taskId ?? '').trim();
    if (!id) throw new Error('无效的定时任务 ID');
    const res = this.db.prepare('DELETE FROM sa_scheduled_tasks WHERE id=?').run(id);
    return { ok: true, deleted: res.changes > 0 };
  }

  // ===== Usage & Efficiency Analytics (P2) =====
  getUsageAnalytics({ days = 14, projectRoot = null } = {}) {
    const clampedDays = Math.max(1, Math.min(90, Math.round(Number(days) || 14)));
    const normRoot = projectRoot ? (normalizeProjectRootPath(projectRoot) || projectRoot.trim()) : null;
    const now = new Date();
    const todayStr = now.toISOString().slice(0, 10);

    const dateLabels = [];
    const dailyMap = new Map();
    for (let i = clampedDays - 1; i >= 0; i--) {
      const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - i));
      const isoDate = d.toISOString().slice(0, 10);
      dateLabels.push(isoDate);
      dailyMap.set(isoDate, {
        date: isoDate,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        runs: 0,
        _runIds: new Set(),
      });
    }
    const cutoffDate = dateLabels[0];

    const usageRows = normRoot
      ? this.db.prepare(`
          SELECT u.run_id, u.agent_id, u.input_tokens, u.output_tokens, u.total_tokens, u.cost_usd, u.source, u.created,
                 r.goal AS run_goal, r.conversation AS conversation_id, r.created AS run_created
          FROM sa_usage u
          JOIN sa_runs r ON r.id = u.run_id
          WHERE r.project_root = ?
            AND substr(COALESCE(u.created, r.created), 1, 10) >= ?
        `).all(normRoot, cutoffDate)
      : this.db.prepare(`
          SELECT u.run_id, u.agent_id, u.input_tokens, u.output_tokens, u.total_tokens, u.cost_usd, u.source, u.created,
                 r.goal AS run_goal, r.conversation AS conversation_id, r.created AS run_created
          FROM sa_usage u
          LEFT JOIN sa_runs r ON r.id = u.run_id
          WHERE substr(COALESCE(u.created, r.created), 1, 10) >= ?
        `).all(cutoffDate);

    let totalTokens = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let totalCostUsd = 0;
    let todayCostUsd = 0;
    let unknownUsageEntries = 0;
    const agentMap = new Map();
    const runCostMap = new Map();

    for (const u of usageRows) {
      const inTok = typeof u.input_tokens === 'number' ? u.input_tokens : 0;
      const outTok = typeof u.output_tokens === 'number' ? u.output_tokens : 0;
      const totTok = typeof u.total_tokens === 'number' ? u.total_tokens : (inTok + outTok);
      const cost = typeof u.cost_usd === 'number' ? u.cost_usd : 0;
      const isUnknown = u.total_tokens == null && u.cost_usd == null;
      if (isUnknown) unknownUsageEntries++;

      totalTokens += totTok;
      inputTokens += inTok;
      outputTokens += outTok;
      totalCostUsd += cost;

      const dayKey = String(u.created || u.run_created || todayStr).slice(0, 10);
      if (dayKey === todayStr) todayCostUsd += cost;
      const bucket = dailyMap.get(dayKey);
      if (bucket) {
        bucket.totalTokens += totTok;
        bucket.inputTokens += inTok;
        bucket.outputTokens += outTok;
        bucket.costUsd += cost;
        if (u.run_id) bucket._runIds.add(u.run_id);
      }

      const agentKey = String(u.agent_id || '').trim() || 'unknown';
      const ag = agentMap.get(agentKey) || { agentId: agentKey, totalTokens: 0, costUsd: 0, entriesCount: 0 };
      ag.totalTokens += totTok;
      ag.costUsd += cost;
      ag.entriesCount += 1;
      agentMap.set(agentKey, ag);

      if (u.run_id) {
        const rr = runCostMap.get(u.run_id) || {
          runId: u.run_id,
          conversationId: u.conversation_id || '',
          title: u.run_goal || u.run_id,
          totalTokens: 0,
          costUsd: 0,
          created: u.run_created || u.created || '',
        };
        rr.totalTokens += totTok;
        rr.costUsd += cost;
        runCostMap.set(u.run_id, rr);
      }
    }

    const runsRows = normRoot
      ? this.db.prepare(`
          SELECT id, substr(created, 1, 10) AS day_key
          FROM sa_runs
          WHERE project_root = ? AND substr(created, 1, 10) >= ?
        `).all(normRoot, cutoffDate)
      : this.db.prepare(`
          SELECT id, substr(created, 1, 10) AS day_key
          FROM sa_runs
          WHERE substr(created, 1, 10) >= ?
        `).all(cutoffDate);
    for (const rr of runsRows) {
      const bucket = dailyMap.get(rr.day_key);
      if (bucket) bucket._runIds.add(rr.id);
    }

    const taskStats = normRoot
      ? this.db.prepare(`
          SELECT
            COUNT(*) AS total,
            SUM(CASE WHEN t.state IN ('DONE', 'COMPLETED', 'MERGED', 'INTEGRATED') OR t.acceptance_state = 'accepted' THEN 1 ELSE 0 END) AS completed,
            SUM(CASE WHEN t.state IN ('FAILED', 'CANCELLED') THEN 1 ELSE 0 END) AS failed
          FROM sa_tasks t
          JOIN sa_runs r ON r.id = t.run
          WHERE r.project_root = ? AND substr(COALESCE(t.created, r.created), 1, 10) >= ?
        `).get(normRoot, cutoffDate)
      : this.db.prepare(`
          SELECT
            COUNT(*) AS total,
            SUM(CASE WHEN t.state IN ('DONE', 'COMPLETED', 'MERGED', 'INTEGRATED') OR t.acceptance_state = 'accepted' THEN 1 ELSE 0 END) AS completed,
            SUM(CASE WHEN t.state IN ('FAILED', 'CANCELLED') THEN 1 ELSE 0 END) AS failed
          FROM sa_tasks t
          LEFT JOIN sa_runs r ON r.id = t.run
          WHERE substr(COALESCE(t.created, r.created), 1, 10) >= ?
        `).get(cutoffDate);

    const deliveryStats = normRoot
      ? this.db.prepare(`
          SELECT
            COUNT(*) AS total,
            SUM(CASE WHEN d.acceptance_status = 'accepted' THEN 1 ELSE 0 END) AS accepted
          FROM sa_deliveries d
          JOIN sa_runs r ON r.id = d.run_id
          WHERE r.project_root = ? AND substr(d.created, 1, 10) >= ?
        `).get(normRoot, cutoffDate)
      : this.db.prepare(`
          SELECT
            COUNT(*) AS total,
            SUM(CASE WHEN d.acceptance_status = 'accepted' THEN 1 ELSE 0 END) AS accepted
          FROM sa_deliveries d
          WHERE substr(d.created, 1, 10) >= ?
        `).get(cutoffDate);

    const totalTasks = Number(taskStats?.total || 0);
    const completedTasks = Number(taskStats?.completed || 0);
    const failedTasks = Number(taskStats?.failed || 0);
    const totalDeliveries = Number(deliveryStats?.total || 0);
    const acceptedDeliveries = Number(deliveryStats?.accepted || 0);

    const dailySeries = dateLabels.map(d => {
      const b = dailyMap.get(d);
      return {
        date: b.date,
        totalTokens: b.totalTokens,
        inputTokens: b.inputTokens,
        outputTokens: b.outputTokens,
        costUsd: Math.round(b.costUsd * 1e6) / 1e6,
        runs: b._runIds.size,
      };
    });

    const byAgent = Array.from(agentMap.values())
      .map(a => ({ ...a, costUsd: Math.round(a.costUsd * 1e6) / 1e6 }))
      .sort((a, b) => b.totalTokens - a.totalTokens || b.costUsd - a.costUsd);

    const topRuns = Array.from(runCostMap.values())
      .map(r => ({ ...r, costUsd: Math.round(r.costUsd * 1e6) / 1e6 }))
      .sort((a, b) => b.costUsd - a.costUsd || b.totalTokens - a.totalTokens)
      .slice(0, 10);

    return {
      summary: {
        days: clampedDays,
        projectRoot: normRoot || '',
        totalTokens,
        inputTokens,
        outputTokens,
        totalCostUsd: Math.round(totalCostUsd * 1e6) / 1e6,
        todayCostUsd: Math.round(todayCostUsd * 1e6) / 1e6,
        runCount: runsRows.length,
        totalTasks,
        completedTasks,
        failedTasks,
        taskSuccessRate: totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 1000) / 10 : null,
        totalDeliveries,
        acceptedDeliveries,
        deliveryAcceptRate: totalDeliveries > 0 ? Math.round((acceptedDeliveries / totalDeliveries) * 1000) / 10 : null,
        unknownUsageEntries,
      },
      dailySeries,
      byAgent,
      topRuns,
    };
  }

  // Backwards-compatible alias for buildContextPackage.
  context(task) {
    return this.buildContextPackage(task);
  }
}
