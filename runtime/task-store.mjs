import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { DEFAULT_ROLES } from './roles.mjs';
import { DEFAULT_POLICY, computeActionDigest, computeSha256, redactSecrets } from './policy.mjs';
import { resolveApprovalEvidence } from './approval-evidence.mjs';

function normalizeProjectRootPath(dirPath) {
  if (!dirPath || typeof dirPath !== 'string' || !dirPath.trim()) return null;
  const resolved = path.resolve(dirPath.trim());
  try {
    return existsSync(resolved) ? realpathSync(resolved) : resolved;
  } catch {
    return resolved;
  }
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
    `);

    // Forward-compatible column migrations for existing SQLite databases (T15).
    this.#ensureColumn('sa_runs', 'conversation', 'TEXT');
    this.#ensureColumn('sa_runs', 'mentions_json', "TEXT NOT NULL DEFAULT '[]'");
    this.#ensureColumn('sa_runs', 'status', "TEXT NOT NULL DEFAULT 'ACTIVE'");
    this.#ensureColumn('sa_runs', 'budget_json', "TEXT NOT NULL DEFAULT '{}'");
    this.#ensureColumn('sa_runs', 'project_root', 'TEXT');
    this.#ensureColumn('sa_runs', 'repair_rounds', 'INTEGER NOT NULL DEFAULT 0');
    this.#ensureColumn('sa_runs', 'updated', 'TEXT');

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

    this.#migrateConversations();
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

  #seedDefaultRoles() {
    const count = this.db.prepare('SELECT count(*) AS n FROM sa_roles').get().n;
    if (count > 0) return;
    const stmt = this.db.prepare(
      'INSERT OR IGNORE INTO sa_roles(id,name,description,profile_id,instructions,mode) VALUES(?,?,?,?,?,?)'
    );
    for (const role of DEFAULT_ROLES) {
      stmt.run(role.id, role.name, role.description, role.profileId, role.instructions, role.mode);
    }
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

  listRoles() {
    return this.db.prepare('SELECT id,name,description,profile_id,instructions,mode FROM sa_roles ORDER BY rowid').all().map(r => ({
      id: r.id,
      name: r.name,
      description: r.description,
      profileId: r.profile_id,
      instructions: r.instructions,
      mode: r.mode,
    }));
  }

  saveRole(role) {
    if (!role || typeof role.id !== 'string' || !/^[a-z][a-z0-9_-]{0,39}$/.test(role.id)) {
      throw new Error('INVALID_ROLE_ID');
    }
    if (typeof role.name !== 'string' || !role.name.trim()) throw new Error('INVALID_ROLE_NAME');
    if (typeof role.profileId !== 'string' || !role.profileId.trim()) throw new Error('INVALID_PROFILE_ID');
    const mode = role.mode === 'workspace-write' ? 'workspace-write' : 'read-only';
    this.db.prepare(`
      INSERT INTO sa_roles(id,name,description,profile_id,instructions,mode,updated)
      VALUES(?,?,?,?,?,?,CURRENT_TIMESTAMP)
      ON CONFLICT(id) DO UPDATE SET
        name=excluded.name,
        description=excluded.description,
        profile_id=excluded.profile_id,
        instructions=excluded.instructions,
        mode=excluded.mode,
        updated=CURRENT_TIMESTAMP
    `).run(
      role.id,
      role.name.trim().slice(0, 64),
      String(role.description ?? '').trim().slice(0, 400),
      role.profileId.trim(),
      String(role.instructions ?? '').trim().slice(0, 4000),
      mode,
    );
    return this.listRoles();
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
    this.#emit(runtimeEvent);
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

  record(goal, plan, request, meta = {}) {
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
    return this.transaction(() => {
      const run = randomUUID();
      this.db.prepare(
        'INSERT INTO sa_runs(id,goal,conversation,mentions_json,status,budget_json,project_root) VALUES(?,?,?,?,?,?,?)'
      ).run(
        run,
        safeGoal,
        meta.conversation ?? null,
        JSON.stringify(meta.mentions ?? []),
        'ACTIVE',
        JSON.stringify(meta.budget ?? this.policy),
        meta.projectRoot ?? null,
      );
      if (request) {
        this.db.prepare("UPDATE sa_requests SET state='PLANNED',run=? WHERE request=?").run(run, request);
      }

      const keyToTaskId = new Map();
      const created = plan.map(spec => {
        const taskId = randomUUID();
        keyToTaskId.set(spec.id, taskId);
        const safeSpec = redactSecrets({
          ...spec,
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
        }, { runId: run, agentId: item.spec.agentId });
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
          });
        }
        const summaryLines = created.map(c => `- [${c.spec.id}] ${c.spec.roleName ? `@${c.spec.roleName} (${c.spec.agent || c.spec.agentId})` : (c.spec.agent || c.spec.agentId || 'Agent')}: ${c.spec.objective}`).join('\n');
        this.addMessage({
          conversationId: meta.conversation,
          runId: run,
          role: 'assistant',
          content: `已拆解为 ${created.length} 个子任务：\n${summaryLines}`,
          metadata: { kind: 'plan_created', taskCount: created.length },
        });
      }

      return created.map(item => this.get(item.taskId));
    });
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
        this.db.prepare('DELETE FROM sa_messages WHERE run_id=?').run(runId);
        this.db.prepare('DELETE FROM sa_requests WHERE run=?').run(runId);
        this.db.prepare('DELETE FROM sa_events WHERE run_id=? OR task IN (SELECT id FROM sa_tasks WHERE run=?)').run(runId, runId);
        this.db.prepare('DELETE FROM sa_artifacts WHERE run_id=?').run(runId);
        this.db.prepare('DELETE FROM sa_approvals WHERE run_id=?').run(runId);
        this.db.prepare('DELETE FROM sa_usage WHERE run_id=?').run(runId);
        this.db.prepare('DELETE FROM sa_workspaces WHERE run_id=?').run(runId);
        this.db.prepare('DELETE FROM sa_attempts WHERE task IN (SELECT id FROM sa_tasks WHERE run=?)').run(runId);
        this.db.prepare('DELETE FROM sa_task_dependencies WHERE task_id IN (SELECT id FROM sa_tasks WHERE run=?) OR depends_on_task_id IN (SELECT id FROM sa_tasks WHERE run=?)').run(runId, runId);
        this.db.prepare('DELETE FROM sa_tasks WHERE run=?').run(runId);
        this.db.prepare('DELETE FROM sa_runs WHERE id=?').run(runId);
      }

      this.db.prepare('DELETE FROM sa_queued_messages WHERE conversation_id=?').run(id);
      this.db.prepare('DELETE FROM sa_conversation_queue_state WHERE conversation_id=?').run(id);
      this.db.prepare('DELETE FROM sa_steers WHERE conversation_id=?').run(id);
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

  addMessage({ conversationId, runId = null, role, content, mentions = [], metadata = {} }) {
    if (!conversationId || typeof conversationId !== 'string') throw new Error('INVALID_CONVERSATION_ID');
    if (!['user', 'assistant', 'system'].includes(role)) throw new Error('INVALID_MESSAGE_ROLE');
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
        }, { runId });
      }
    } else {
      this.#emit({
        schemaVersion: 1,
        eventId: randomUUID(),
        conversationId,
        runId: null,
        type: 'conversation.message',
        timestamp: created,
        payload: { messageId: id, role, content: safeContent.slice(0, 600) },
      });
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

      this.db.prepare(`
        INSERT INTO sa_conversations(id, title, project_root, latest_run_id, archived, created, updated)
        VALUES(?,?,?,NULL,0,?,?)
      `).run(newConvId, forkedTitle, sourceConv?.project_root ?? null, nowIso, nowIso);

      const insertMsg = this.db.prepare(`
        INSERT INTO sa_messages(id,conversation_id,run_id,role,content,mentions_json,metadata_json,created)
        VALUES(?,?,?,?,?,?,?,?)
      `);
      for (const r of rows) {
        const meta = JSON.parse(r.metadata_json || '{}');
        meta.forkedFrom = { conversationId, messageId: r.id };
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
          ...spec,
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
        ...spec,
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

  getRun(runId) {
    const row = this.db.prepare('SELECT * FROM sa_runs WHERE id=?').get(runId);
    if (!row) throw new Error('Run not found');
    const tasks = this.tasks(runId);
    const rawApprovals = this.listApprovals(runId);
    const artifacts = this.listArtifacts(runId);
    const workspaces = this.listWorkspaces(runId);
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
    const messages = row.conversation ? this.listMessages(row.conversation) : [];
    const steers = row.conversation ? this.listSteers(row.conversation, runId) : [];
    const queue = row.conversation ? this.getQueueState(row.conversation) : null;
    return {
      runId: row.id,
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
      usage,
      steers,
      queue,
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

  history() {
    const convs = this.db.prepare(`
      SELECT id, title, project_root, latest_run_id, manual_title, created, updated
      FROM sa_conversations
      WHERE archived = 0
      ORDER BY updated ASC, rowid ASC
    `).all();
    return convs.map(conv => {
      const latestReq = this.db
        .prepare('SELECT run, state FROM sa_requests WHERE conversation=? ORDER BY rowid DESC LIMIT 1')
        .get(conv.id);
      const runId = conv.latest_run_id || latestReq?.run || null;
      const runRow = runId ? this.db.prepare('SELECT status, project_root FROM sa_runs WHERE id=?').get(runId) : null;
      return {
        id: conv.id,
        title: conv.title,
        manualTitle: Boolean(conv.manual_title),
        body: conv.title,
        projectRoot: conv.project_root || runRow?.project_root || null,
        runId,
        runStatus: runRow?.status || null,
        plan: runId ? this.tasks(runId) : [],
        messages: this.listMessages(conv.id),
        approvals: runId ? this.listApprovals(runId) : [],
        workspaces: runId ? this.listWorkspaces(runId) : [],
        usage: runId ? this.getRunUsage(runId) : null,
        state: latestReq?.state || runRow?.status || 'DIRECT',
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
    const safeMode = executionMode === 'auto' ? 'auto' : 'step';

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
  getTaskSnapshot({ projectRoot = null, conversationId = null, scope = null } = {}) {
    const targetProjectRoot = normalizeProjectRootPath(projectRoot);
    const targetConversationId = typeof conversationId === 'string' && conversationId.trim()
      ? conversationId.trim()
      : null;
    const effectiveScope = scope === 'project' || scope === 'conversation'
      ? scope
      : (targetConversationId ? 'conversation' : (projectRoot !== null && projectRoot !== undefined ? 'project' : 'all'));

    if (effectiveScope === 'project' && !targetProjectRoot) {
      return {
        generatedAt: new Date().toISOString(),
        projectRoot: null,
        projectName: '',
        conversations: [],
        tasks: [],
      };
    }

    if (effectiveScope === 'conversation' && !targetConversationId) {
      return {
        generatedAt: new Date().toISOString(),
        projectRoot: targetProjectRoot,
        projectName: targetProjectRoot ? path.basename(targetProjectRoot) : '',
        conversations: [],
        tasks: [],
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

    const matchedConvMap = new Map();
    const firstMatchedRunByConv = new Map();
    const tasks = [];
    const seenTaskIds = new Set();

    for (const run of runRows) {
      const resolvedConvId = run.resolved_conversation_id
        ? String(run.resolved_conversation_id).trim()
        : null;
      const conv = resolvedConvId ? (convById.get(resolvedConvId) || null) : null;
      if (conv && Number(conv.archived) === 1) {
        continue;
      }

      const rawRunProjectRoot = typeof run.run_project_root === 'string' && run.run_project_root.trim()
        ? run.run_project_root.trim()
        : null;
      const normRunProjectRoot = normalizeProjectRootPath(rawRunProjectRoot);

      if (effectiveScope === 'project') {
        if (!normRunProjectRoot || normRunProjectRoot !== targetProjectRoot) {
          continue;
        }
      } else if (effectiveScope === 'conversation') {
        if (!resolvedConvId || resolvedConvId !== targetConversationId) {
          continue;
        }
        if (targetProjectRoot && (!normRunProjectRoot || normRunProjectRoot !== targetProjectRoot)) {
          continue;
        }
      }

      if (resolvedConvId && !firstMatchedRunByConv.has(resolvedConvId)) {
        firstMatchedRunByConv.set(resolvedConvId, run.id);
      }
      const latestRunIdForConv = conv?.latest_run_id
        || (resolvedConvId ? firstMatchedRunByConv.get(resolvedConvId) : null)
        || run.id;
      const isLatestRun = resolvedConvId ? (run.id === latestRunIdForConv) : true;

      const runTasks = this.tasks(run.id);
      const pendingApprovals = this.listApprovals(run.id).filter(ap => ap.decision === 'pending');

      if (resolvedConvId && !matchedConvMap.has(resolvedConvId)) {
        matchedConvMap.set(resolvedConvId, {
          id: resolvedConvId,
          title: conv?.title || run.goal || '未命名会话',
          manualTitle: Boolean(conv?.manual_title),
          projectRoot: rawRunProjectRoot,
          runId: latestRunIdForConv,
          runStatus: run.status || null,
          goal: run.goal || conv?.title || '',
          created: conv?.created || run.created,
          updated: conv?.updated || run.updated || run.created,
          _order: conv ? conv._order : 1000000,
        });
      }

      for (const task of runTasks) {
        if (!task?.taskId || seenTaskIds.has(task.taskId)) continue;
        seenTaskIds.add(task.taskId);

        const matchedApproval = pendingApprovals.find(ap => ap.taskId === task.taskId)
          || (task.state === 'WAITING_APPROVAL' ? pendingApprovals.find(ap => !ap.taskId) : null)
          || null;

        tasks.push({
          taskId: task.taskId,
          runId: run.id,
          runGoal: run.goal || '',
          runStatus: run.status || null,
          runCreated: run.created || null,
          isLatestRun,
          planKey: task.planKey,
          conversationId: resolvedConvId,
          conversationTitle: conv?.title || run.goal || '未关联会话',
          conversationManualTitle: Boolean(conv?.manual_title),
          projectRoot: rawRunProjectRoot,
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
          result: task.result ? String(task.result).slice(0, 600) : null,
          created: task.created,
          updated: task.updated,
          startedAt: task.startedAt ?? null,
          endedAt: task.endedAt ?? null,
          pendingApproval: matchedApproval
            ? {
                id: matchedApproval.id,
                kind: matchedApproval.kind,
                title: matchedApproval.title,
                description: matchedApproval.description,
                targetBranch: matchedApproval.payload?.targetBranch || null,
                branch: matchedApproval.payload?.integrationBranch || matchedApproval.payload?.branch || null,
                expectedHeadCommit: matchedApproval.payload?.expectedHeadCommit || null,
              }
            : null,
        });
      }
    }

    const conversations = [...matchedConvMap.values()]
      .sort((a, b) => a._order - b._order)
      .map(({ _order, ...summary }) => summary);

    return {
      generatedAt: new Date().toISOString(),
      projectRoot: targetProjectRoot,
      projectName: targetProjectRoot ? path.basename(targetProjectRoot) : '',
      conversations,
      tasks,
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
    if (!['approved', 'rejected'].includes(decision)) throw new Error('INVALID_APPROVAL_DECISION');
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
      this.db.prepare('UPDATE sa_approvals SET decision=?, resolved_at=CURRENT_TIMESTAMP WHERE id=?').run(decision, approvalId);
      if (approval.taskId) {
        this.event(approval.taskId, approval.attemptId, 'approval.resolved', {
          approvalId, decision, actionDigest,
        }, { runId: approval.runId });
      }
      return this.getApproval(approvalId);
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

    const role = task.roleId ? this.listRoles().find(r => r.id === task.roleId) : null;
    const instructions = [];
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

  // Backwards-compatible alias for buildContextPackage.
  context(task) {
    return this.buildContextPackage(task);
  }
}
