import { randomUUID } from 'node:crypto';
import { encodeColumnar } from '@dbstudio/core-ipc-codec';
import type { PgDriver } from '@dbstudio/core-driver-postgresql';
import type { PgRelation } from '@dbstudio/core-schema-cache';
import { PgDriverError } from '@dbstudio/core-driver-postgresql/metadata';
import type {
  PgConfirmMutationResult, PgPrepareMutationRequest, PgPreviewStatement, PgTableTarget, QueryOutcomeDto,
} from '../shared/ipc-channels.js';
import {
  describePgError, pgConnectionLost, pgEditorPreview, pgGridPreview, pgRelationRevision,
  requirePgDatabase, requirePgRelation, runPgRead, validatePgWriteTarget,
} from './pg-workspace.js';

export interface PgMutationPlan {
  mode: PgPrepareMutationRequest['mode'];
  database: string;
  schema: string | null;
  statements: PgPreviewStatement[];
  revisions: Map<string, string>;
}

function targetKey(target: PgTableTarget): string {
  return JSON.stringify([target.database, target.schema, target.table]);
}

export async function preparePgPlan(driver: PgDriver, request: PgPrepareMutationRequest, assertWritable: () => void) {
  const database = request.mode === 'grid' ? request.target.database : request.database;
  const schema = request.mode === 'editor' ? request.schema ?? null : null;
  requirePgDatabase(driver, database);
  const revisions = new Map<string, string>();
  if (request.mode === 'grid') {
    assertWritable();
    const relation = await requirePgRelation(driver, request.target);
    const preview = pgGridPreview(request, relation);
    revisions.set(targetKey(request.target), pgRelationRevision(relation));
    const plan: PgMutationPlan = { mode: 'grid', database, schema, statements: preview.statements, revisions };
    return { preview, plan: preview.statements.length && !preview.rejected.length ? plan : null };
  }
  const statements = pgEditorPreview(request, false);
  if (statements.every(statement => statement.kind === 'select')) return { preview: { statements, rejected: [] }, plan: null };
  assertWritable();
  const relations = new Map<string, PgRelation>();
  for (const statement of statements) {
    if (!statement.target) continue;
    const target = statement.target;
    const key = targetKey(target);
    let relation = relations.get(key);
    if (!relation) {
      relation = await requirePgRelation(driver, target);
      relations.set(key, relation);
      revisions.set(key, pgRelationRevision(relation));
    }
    validatePgWriteTarget(relation, statement.kind);
  }
  const plan: PgMutationPlan = { mode: 'editor', database, schema, statements, revisions };
  return { preview: { statements, rejected: [] }, plan };
}

export async function executePgPlan(
  driver: PgDriver,
  plan: PgMutationPlan,
  assertWritable: () => void,
  cancelled: () => boolean,
): Promise<PgConfirmMutationResult> {
  const grid = plan.mode === 'grid';
  const response: PgConfirmMutationResult = { outcome: 'ok', committed: false, completed: 0, results: [], returned: [], conflicts: [] };
  let began = false;
  let possibleCommit = false;
  const assertCurrent = () => {
    if (cancelled()) throw new PgDriverError('CANCELLED', 'PostgreSQL 写入已停止');
    assertWritable();
  };
  const rollback = async () => {
    began = false;
    try {
      const result = await driver.query('ROLLBACK');
      if (result.command !== 'ROLLBACK') throw new Error('回滚确认不匹配');
    } catch {
      driver.abortQuery();
      throw new PgDriverError('08006', 'PostgreSQL 未确认回滚，会话已断开');
    }
  };
  try {
    requirePgDatabase(driver, plan.database);
    assertCurrent();
    if (grid) {
      await driver.query('BEGIN');
      began = true;
    }
    // 确认前整批重新核对。第二条目标变了时，不发送第一条。
    const relations = new Map<string, PgRelation>();
    for (const statement of plan.statements) {
      if (!statement.target) continue;
      assertCurrent();
      const target = statement.target;
      const key = targetKey(target);
      let live = relations.get(key);
      if (!live) {
        live = await requirePgRelation(driver, target);
        if (plan.revisions.get(key) !== pgRelationRevision(live)) {
          throw new PgDriverError('SOURCE_CHANGED', 'PostgreSQL 表结构或权限已变化，请刷新并重新预演');
        }
        relations.set(key, live);
      }
      validatePgWriteTarget(live, statement.kind);
    }
    for (const statement of plan.statements) {
      assertCurrent();
      if (statement.kind === 'select') {
        response.results.push(await runPgRead(driver, {
          sql: statement.sql, params: statement.params, schema: plan.schema, queryId: randomUUID(), cancelled,
        }));
      } else {
        const started = Date.now();
        possibleCommit = !grid;
        const result = await driver.queryStatement(statement.sql, statement.params);
        possibleCommit = false;
        if (grid && result.rowCount !== 1) {
          const conflict = result.rowCount === 0;
          response.outcome = conflict ? 'conflict' : 'ambiguous';
          response.conflicts.push({
            index: response.completed, kind: statement.kind, expect: 'one', actual: result.rowCount ?? 0,
            outcome: response.outcome, reason: conflict ? '未命中原记录或触发器抑制写入，请回读后确认'
              : '影响行数无法确认或超过一行，已停止此次写入',
            sql: statement.sql, executedBefore: response.completed, refId: statement.refId,
          });
          break;
        }
        response.results.push(writeResult(driver, statement.kind, result.command, result.rowCount, Date.now() - started, plan.schema));
        const row = grid && statement.refId ? result.rows[0] : undefined;
        if (row && statement.refId) {
          response.returned.push({ refId: statement.refId, values: row, columns: result.fields.map(field => field.name) });
        }
      }
      response.completed++;
    }
    if (grid && response.outcome !== 'ok') {
      await rollback();
    } else if (grid) {
      assertCurrent();
      possibleCommit = true;
      const commit = await driver.query('COMMIT');
      possibleCommit = false;
      began = false;
      if (commit.command !== 'COMMIT') throw new PgDriverError('MUTATION_REJECTED', 'PostgreSQL 未确认提交事务');
    }
    response.committed = response.outcome === 'ok';
  } catch (error) {
    response.conflicts.length = 0;
    response.error = pgErrorResponse(error);
    response.outcome = possibleCommit && pgConnectionLost(error) ? 'unknown' : 'failed';
    if (cancelled() && response.error.code === '57014') {
      response.error = { code: 'CANCELLED', message: 'PostgreSQL 写入已停止' };
    }
    if (began && !pgConnectionLost(error)) {
      try {
        await rollback();
      } catch (cleanup) {
        response.error = pgErrorResponse(cleanup);
      }
    }
  }
  if (grid && !response.committed) {
    response.results = [];
    response.returned = [];
  }
  return response;
}

function pgErrorResponse(error: unknown) {
  const { code, message } = describePgError(error);
  return { code, message };
}

function writeResult(
  driver: PgDriver,
  kind: 'insert' | 'update' | 'delete',
  command: string,
  affected: number | null,
  elapsedMs: number,
  schema: string | null,
): QueryOutcomeDto {
  return {
    payload: encodeColumnar([], []), elapsedMs, rowCount: 0, affectedRows: affected ?? 0, insertId: null,
    statementKind: kind, info: null, warnings: 0, cancelled: false, truncated: false, queryId: null,
    currentDatabase: driver.database, source: null, postgres: { command, rowCount: affected, schema },
  };
}
