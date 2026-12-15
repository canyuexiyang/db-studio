import { quotePgIdentifier, quotePgQualified } from '@dbstudio/core-sql-ident';
import { blankFilter, buildWhere } from '@dbstudio/core-filter';
import { buildMutationPlan, isEditable, locateColumns, type EditWithLocate } from '@dbstudio/core-mutation';
import { toPgTableMeta, type PgRelation } from '@dbstudio/core-schema-cache';
import { checkPgEditorMutation, checkReadOnly, extractSingleTable } from '@dbstudio/core-sql-guard';
import { splitStatements } from '@dbstudio/core-sql-editor';
import type { ConnectionConfig } from '@dbstudio/core-connection';
import type { PgCommand, PgDriver, PgField } from '@dbstudio/core-driver-postgresql';
import { PgDriverError, readPgCatalog, readPgRelation } from '@dbstudio/core-driver-postgresql/metadata';
import { encodeColumnar, type ColumnDescriptor, type ColumnarPayload } from '@dbstudio/core-ipc-codec';
import type {
  PgForeignKeyLink, PgForeignKeysResult, PgObjectInfoRequest, PgObjectInfoResult, PgOpenTableRequest,
  PgPrepareMutationRequest, PgPreviewStatement, PgTableTarget, QueryOutcomeDto,
} from '../shared/ipc-channels.js';
import { createResultCollector, RESULT_ROW_BUDGET } from './result-budget.js';

const PREVIEW_ROWS = [128, 512, 2048];
const PREVIEW_BYTES = 1024 * 1024;
const DEFAULT_LIMIT = 3000;
const PROBE_LIMIT = 2;

export function pgConnectionLost(error: unknown): boolean {
  const code = String((error as { code?: unknown } | null)?.code ?? '');
  return /^08[0-9A-Z]{3}$/.test(code) || /^(57P0[1-3]|EPIPE|ETIMEDOUT|ECONN(?:REFUSED|RESET)|E(?:HOST|NET)UNREACH)$/.test(code);
}

export function describePgError(error: unknown): PgDriverError {
  if (error instanceof PgDriverError) return error;
  const rawCode = (error as { code?: unknown } | null)?.code;
  const code = typeof rawCode === 'string' && /^[A-Z0-9_]{3,64}$/.test(rawCode) ? rawCode : 'POSTGRES_ERROR';
  const known: Record<string, string> = {
    '3D000': 'PostgreSQL 库不存在。请填写有权连接的初始库',
    '3F000': 'PostgreSQL schema 不存在',
    '42P01': 'PostgreSQL 表或视图不存在',
    '42703': '指定的 PostgreSQL 列不存在',
    '42501': 'PostgreSQL 权限不足',
    '57014': 'PostgreSQL 查询被服务器中断或超过执行时限',
    '42601': 'PostgreSQL SQL 语法错误',
    '23505': 'PostgreSQL 唯一键冲突',
    '23503': 'PostgreSQL 外键约束不满足',
    '23502': 'PostgreSQL 必填列为空',
    '22P02': '约束类型无法接受当前输入值',
    '28P01': 'PostgreSQL 用户名或密码校验失败',
    '28000': 'PostgreSQL 认证被拒绝',
    'ERR_TLS_CERT_ALTNAME_INVALID': 'PostgreSQL 服务器证书与目标主机不匹配',
    'SELF_SIGNED_CERT_IN_CHAIN': 'PostgreSQL 服务器证书链未经信任',
    'DEPTH_ZERO_SELF_SIGNED_CERT': 'PostgreSQL 服务器证书未经信任',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE': '无法验证 PostgreSQL 服务器证书签名',
    'CERT_HAS_EXPIRED': 'PostgreSQL 服务器证书已过期',
  };
  const reason = pgConnectionLost(error) ? 'PostgreSQL 连接已中断' : known[code] ?? 'PostgreSQL 操作失败';
  const position = Number((error as { position?: unknown } | null)?.position);
  return new PgDriverError(code, Number.isSafeInteger(position) && position > 0 ? `${reason}（位置 ${position}）` : reason);
}

export function describePgConnectionError(
  error: unknown, config: Pick<ConnectionConfig, 'postgres' | 'defaultDatabase'>,
): PgDriverError {
  const problem = describePgError(error);
  if (config.postgres?.sslMode !== 'disable' && problem.code === 'POSTGRES_ERROR' &&
      error instanceof Error && error.message === 'The server does not support SSL connections') {
    return new PgDriverError(problem.code, 'PostgreSQL 服务端不支持 TLS。请核对提供 TLS 的服务端口。若确认是可信本地实例的明文端口，可将「传输加密」设为「关闭（disable）」。');
  }
  if (problem.code === '3D000') {
    const reason = config.defaultDatabase
      ? '目标 PostgreSQL 库不存在。请核对库名并选择有权连接的已有数据库。'
      : '「默认数据库」留空时，PostgreSQL 会尝试与用户名同名的库，该库不存在。请填写有权连接的数据库，例如已授权的 postgres 库。';
    return new PgDriverError(problem.code, reason);
  }
  return problem;
}

export function requirePgDatabase(driver: PgDriver, database: string): void {
  if (!database || driver.database !== database) {
    throw new PgDriverError('SOURCE_CHANGED', 'PostgreSQL 当前库已变化，请先切换到请求指定的库');
  }
}

export async function requirePgRelation(driver: PgDriver, target: PgTableTarget): Promise<PgRelation> {
  requirePgDatabase(driver, target.database);
  quotePgQualified([target.schema, target.table], driver.maxIdentifierLength);
  if (target.schema.startsWith('pg_') || target.schema === 'information_schema') {
    throw new PgDriverError('NOT_IMPLEMENTED', '系统 schema 通过只读 SQL 查询');
  }
  const relation = await readPgRelation(driver.query.bind(driver), target.schema, target.table);
  if (!relation) throw new PgDriverError('NOT_FOUND', 'PostgreSQL 表不可见或已不存在');
  return { ...relation, maxIdentifierLength: driver.maxIdentifierLength };
}

export async function pgObjectInfo(driver: PgDriver, request: PgObjectInfoRequest): Promise<PgObjectInfoResult> {
  requirePgDatabase(driver, request.database);
  quotePgIdentifier(request.schema, driver.maxIdentifierLength);
  if (!Number.isSafeInteger(request.oid) || request.oid <= 0) throw new PgDriverError('VALIDATION', 'PostgreSQL 对象编号无效');
  const catalog = await readPgCatalog(driver.query.bind(driver), driver.database, request.schema);
  const object = catalog.schemas[0]?.objects.find(item => item.oid === request.oid && item.kind === request.kind);
  if (!object) throw new PgDriverError('NOT_FOUND', 'PostgreSQL 对象不可见或已不存在');
  let definitionSql: string | undefined;
  switch (object.kind) {
    case 'view':
    case 'materializedView': definitionSql = 'SELECT pg_get_viewdef($1::oid, true)'; break;
    case 'function':
    case 'procedure': definitionSql = 'SELECT pg_get_functiondef($1::oid)'; break;
    case 'trigger': definitionSql = 'SELECT pg_get_triggerdef($1::oid, true)'; break;
  }
  const value = definitionSql ? (await driver.query(definitionSql, [object.oid])).rows[0]?.[0] : null;
  return { object, definition: typeof value === 'string' ? value : null };
}

const FOREIGN_KEY_ACTIONS: Record<string, string> = {
  a: 'NO ACTION', r: 'RESTRICT', c: 'CASCADE', n: 'SET NULL', d: 'SET DEFAULT',
};

export async function pgForeignKeys(driver: PgDriver, target: PgTableTarget): Promise<PgForeignKeysResult> {
  const relation = await requirePgRelation(driver, target);
  const { rows } = await driver.query(`
    SELECT k.oid, k.conname, ns.nspname, src.relname, nr.nspname, dest.relname,
        sa.attname, da.attname, k.confupdtype, k.confdeltype, src.oid, dest.oid,
        has_column_privilege(src.oid, sa.attnum, 'SELECT') AND has_column_privilege(dest.oid, da.attnum, 'SELECT')
    FROM pg_constraint k JOIN pg_class src ON src.oid = k.conrelid
    JOIN pg_class dest ON dest.oid = k.confrelid
    JOIN pg_namespace ns ON ns.oid = src.relnamespace JOIN pg_namespace nr ON nr.oid = dest.relnamespace
    CROSS JOIN LATERAL unnest(k.conkey, k.confkey) WITH ORDINALITY AS pair(src, dest, position)
    JOIN pg_attribute sa ON sa.attrelid = src.oid AND sa.attnum = pair.src
    JOIN pg_attribute da ON da.attrelid = dest.oid AND da.attnum = pair.dest
    WHERE k.contype = 'f' AND (k.conrelid = $1::oid OR k.confrelid = $1::oid)
      AND has_schema_privilege(ns.oid, 'USAGE') AND has_schema_privilege(nr.oid, 'USAGE')
    ORDER BY k.oid, pair.position
  `, [relation.oid]);
  const links = new Map<number, { link: PgForeignKeyLink; outgoing: boolean; incoming: boolean; visible: boolean }>();
  for (const [oid, name, sourceSchema, sourceTable, refSchema, refTable, sourceColumn, refColumn, update, remove, src, dest, visible] of rows) {
    let group = links.get(Number(oid));
    if (!group) {
      group = {
        link: {
          name: String(name),
          source: { database: driver.database, schema: String(sourceSchema), table: String(sourceTable) },
          referenced: { database: driver.database, schema: String(refSchema), table: String(refTable) },
          sourceColumns: [], referencedColumns: [],
          onUpdate: FOREIGN_KEY_ACTIONS[String(update)] ?? String(update),
          onDelete: FOREIGN_KEY_ACTIONS[String(remove)] ?? String(remove),
        },
        outgoing: Number(src) === relation.oid, incoming: Number(dest) === relation.oid, visible: true,
      };
      links.set(Number(oid), group);
    }
    group.visible &&= visible === true;
    group.link.sourceColumns.push(String(sourceColumn));
    group.link.referencedColumns.push(String(refColumn));
  }
  const result: PgForeignKeysResult = { outgoing: [], incoming: [] };
  for (const group of links.values()) {
    if (!group.visible) continue;
    if (group.outgoing) result.outgoing.push(group.link);
    if (group.incoming) result.incoming.push(group.link);
  }
  return result;
}

export function pgRelationRevision(relation: PgRelation): string {
  return JSON.stringify([
    relation.oid, relation.kind, relation.inherited, relation.canInsert, relation.canUpdate, relation.canDelete,
    relation.columns.map(column => [
      column.name, column.dataType, column.nullable, column.defaultValue, column.collation, column.postgres,
    ]), relation.indexes,
  ]);
}

export function buildPgOpenTable(req: PgOpenTableRequest, relation: PgRelation, maxIdentifierLength: number) {
  const { target } = req;
  const table = toPgTableMeta(relation);
  if (!table.columns.length) throw new PgDriverError('42501', '当前用户没有可读取的 PostgreSQL 列');
  const columns = new Set(table.columns.map(column => column.name));
  const quote = (name: string) => quotePgIdentifier(name, maxIdentifierLength);
  const select = `SELECT ${Array.from(columns, quote).join(', ')} FROM ${quotePgQualified([target.schema, target.table], maxIdentifierLength)}`;
  const key = locateColumns(table);
  if (req.probe !== undefined) {
    const { probe, offset, orderBy, filter, limit } = req;
    if (offset !== undefined || orderBy !== undefined || filter !== undefined || (limit !== undefined && limit !== PROBE_LIMIT)) {
      throw new PgDriverError('VALIDATION', '按键回读只接受完整定位键，不能混用筛选、排序或分页');
    }
    if (key.length === 0 || !probe || !Array.isArray(probe.columns) || !Array.isArray(probe.values) ||
        probe.columns.length !== key.length || probe.values.length !== key.length ||
        key.some((column, index) => column.name !== probe.columns[index])) {
      throw new PgDriverError('SOURCE_CHANGED', 'PostgreSQL 定位键不完整或已变化，请刷新表结构');
    }
    const params = key.map((column, index) => {
      const value = probe.values[index];
      const oid = column.postgres?.oid;
      if (oid === 17) {
        if (value instanceof Uint8Array) return value;
      } else {
        if (typeof value === 'string' || (typeof value === 'boolean' && oid === 16)) return value;
        const isNumericKey = oid === 20 || oid === 21 || oid === 23 || oid === 26 || oid === 1700;
        if (isNumericKey && typeof value === 'number' && Number.isSafeInteger(value)) return value;
        if (isNumericKey && typeof value === 'bigint') return value.toString();
      }
      throw new PgDriverError('VALIDATION', `列 ${column.name} 的原定位值缺失或无法无损绑定`);
    });
    const where = key.map((column, index) => `${quote(column.name)} = $${index + 1}`).join(' AND ');
    params.push(PROBE_LIMIT);
    return {
      sql: `${select} WHERE ${where} LIMIT $${params.length}`,
      params, limit: PROBE_LIMIT, table, stableOrder: true, estimatedRows: null,
    };
  }
  const limit = Number.isSafeInteger(req.limit) ? Math.max(0, Math.min(RESULT_ROW_BUDGET, req.limit!)) : DEFAULT_LIMIT;
  const offset = Number.isSafeInteger(req.offset) ? Math.max(0, req.offset!) : 0;
  if (req.orderBy != null && !Array.isArray(req.orderBy)) throw new PgDriverError('VALIDATION', '排序格式无效');
  const orderBy = new Map<string, 'ASC' | 'DESC'>();
  for (const item of req.orderBy ?? []) {
    if (!item || !columns.has(item.column) || (item.direction !== 'ASC' && item.direction !== 'DESC')) {
      throw new PgDriverError('VALIDATION', '排序列或方向无效');
    }
    orderBy.set(item.column, item.direction);
  }
  for (const column of key) if (!orderBy.has(column.name)) orderBy.set(column.name, 'ASC');
  const filter = buildWhere(req.filter ?? blankFilter(), {
    dialect: 'postgresql', columns: table.columns, maxIdentifierLength,
  });
  const params = [...filter.params, limit + 1, offset];
  const order = [...orderBy].map(([column, direction]) => `${quote(column)} ${direction}`).join(', ');
  const sql = [
    select,
    filter.sql ? `WHERE ${filter.sql}` : '',
    order ? `ORDER BY ${order}` : '',
    `LIMIT $${params.length - 1} OFFSET $${params.length}`,
  ].filter(Boolean).join(' ');
  return { sql, params, limit, table, stableOrder: key.length > 0, estimatedRows: filter.sql ? null : relation.estimatedRows };
}

export function pgGridPreview(req: Extract<PgPrepareMutationRequest, { mode: 'grid' }>, relation: PgRelation) {
  const table = toPgTableMeta(relation);
  if (!isEditable(table)) throw new PgDriverError('READ_ONLY', '当前 PostgreSQL 表没有可靠定位键，网格为只读');
  if (![req.edits, req.inserts, req.deletes].every(Array.isArray)) {
    throw new PgDriverError('VALIDATION', '网格变更格式无效');
  }
  const updates = new Map<string, EditWithLocate[]>();
  for (const edit of req.edits) {
    if (!edit || typeof edit.rowId !== 'string' || !Array.isArray(edit.locateValues)) {
      throw new PgDriverError('VALIDATION', '网格变更缺少原始定位值');
    }
    const typed = { ...edit, locateValues: edit.locateValues };
    const edits = updates.get(edit.rowId);
    if (edits) edits.push(typed);
    else updates.set(edit.rowId, [typed]);
  }
  const plan = buildMutationPlan(req.target.database, table, {
    updates: [...updates.values()],
    inserts: req.inserts,
    deletes: req.deletes,
  });
  const statements = plan.statements.map(stmt => ({ ...stmt, target: req.target }));
  return { statements, rejected: plan.rejected };
}

export function pgEditorPreview(req: Extract<PgPrepareMutationRequest, { mode: 'editor' }>, readOnly: boolean): PgPreviewStatement[] {
  if (typeof req.sql !== 'string') throw new PgDriverError('VALIDATION', 'SQL 必须是文本');
  const spans = splitStatements(req.sql, 'postgresql');
  if (!spans.length) throw new PgDriverError('VALIDATION', '没有可执行的 PostgreSQL 语句');
  return spans.map(span => {
    const origin = { sql: span.text, start: span.from, end: span.to, params: [] };
    const read = checkReadOnly(span.text, 'postgresql', { requireQualifiedRelations: true });
    if (read.allowed) return { ...origin, kind: 'select', target: null };
    const write = checkPgEditorMutation(span.text);
    const kind = write.statementType;
    if (!write.allowed || !write.target || (kind !== 'insert' && kind !== 'update' && kind !== 'delete')) {
      throw new PgDriverError('VALIDATION', `PostgreSQL 批次在位置 ${span.from + 1} 校验失败：${read.message}`);
    }
    if (readOnly) throw new PgDriverError('READ_ONLY', '只读连接不允许执行 PostgreSQL 写入');
    return { ...origin, kind, target: { database: req.database, ...write.target } };
  });
}

export function validatePgWriteTarget(relation: PgRelation, kind: PgPreviewStatement['kind']): void {
  const table = toPgTableMeta(relation);
  if (!isEditable(table) || (kind === 'insert' && !relation.canInsert) ||
      (kind === 'update' && !relation.canUpdate) || (kind === 'delete' && !relation.canDelete)) {
    throw new PgDriverError('READ_ONLY', '此 PostgreSQL 表或操作不满足阶段 1 写入条件');
  }
}

function pgDescriptors(fields: PgField[]): ColumnDescriptor[] {
  return fields.map(field => ({
    name: field.name, typeCode: 0, postgres: { oid: field.dataTypeID, tableOid: field.tableID, attributeNumber: field.columnID },
  }));
}

export interface PgReadOptions {
  sql: string;
  params: unknown[];
  schema?: string | null;
  relation?: PgRelation;
  limit?: number;
  queryId: string | null;
  onProgress?: (payload: ColumnarPayload) => void;
  cancelled?: () => boolean;
}

export async function runPgRead(driver: PgDriver, options: PgReadOptions): Promise<QueryOutcomeDto> {
  const started = Date.now();
  const collector = createResultCollector();
  let fields: PgField[] = [];
  let hasMore = false;
  let truncated = false;
  let command: PgCommand = { command: null, rowCount: null };
  try {
    command = await driver.queryRows(options.sql, options.params, {
      onFields: incoming => { fields = incoming; },
      onRow: row => {
        if (options.cancelled?.()) return false;
        if (collector.rows.length === options.limit) {
          hasMore = true;
          return false;
        }
        if (!collector.add(row)) {
          truncated = true;
          return false;
        }
        if (options.onProgress && PREVIEW_ROWS.includes(collector.rows.length) && collector.bytes <= PREVIEW_BYTES) {
          options.onProgress(encodeColumnar(collector.rows, pgDescriptors(fields)));
        }
        return true;
      },
    }, options.schema);
  } catch (error) {
    if (!(error instanceof PgDriverError && error.code === 'CANCELLED') || !options.cancelled?.()) throw error;
  }
  const descriptors = pgDescriptors(fields);
  const cancelled = options.cancelled?.() ?? false;
  const source = cancelled ? null : await identifyPgSources(driver, fields, descriptors, options);
  const elapsedMs = Date.now() - started;
  const rowCount = collector.rows.length;
  return {
    payload: encodeColumnar(collector.rows, descriptors), elapsedMs, rowCount, affectedRows: rowCount, insertId: null,
    statementKind: 'select', info: null, warnings: 0, cancelled, truncated, queryId: options.queryId,
    currentDatabase: driver.database, source,
    postgres: { command: command.command, rowCount: command.rowCount, schema: options.schema ?? null },
    ...(options.limit === undefined ? {} : { hasMore: hasMore && !truncated && !cancelled }),
  };
}

async function identifyPgSources(
  driver: PgDriver, fields: PgField[], descriptors: ColumnDescriptor[], options: PgReadOptions,
): Promise<QueryOutcomeDto['source']> {
  const ids = new Set(fields.flatMap(field => field.tableID > 0 && field.columnID > 0 ? [field.tableID] : []));
  if (!ids.size) return null;
  const physical = new Map<string, { schema: string; table: string; column: string }>();
  if (options.relation) {
    const { oid, schema, name: table, columns } = options.relation;
    for (const column of columns) physical.set(`${oid}:${column.postgres.attributeNumber}`, { schema, table, column: column.name });
  } else {
    const { rows } = await driver.query(`
      SELECT c.oid, a.attnum, n.nspname, c.relname, a.attname
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_attribute a ON a.attrelid = c.oid AND NOT a.attisdropped AND a.attnum > 0
      WHERE c.oid = ANY($1::oid[]) AND has_schema_privilege(n.oid, 'USAGE')
        AND has_column_privilege(c.oid, a.attnum, 'SELECT')
    `, [[...ids]]);
    for (const [oid, attnum, schema, table, column] of rows) {
      physical.set(`${oid}:${attnum}`, { schema: String(schema), table: String(table), column: String(column) });
    }
  }
  fields.forEach(({ tableID, columnID }, index) => {
    const provenance = physical.get(`${tableID}:${columnID}`);
    if (provenance) Object.assign(descriptors[index], {
      sourceDatabase: driver.database, sourceSchema: provenance.schema, sourceTable: provenance.table, sourceColumn: provenance.column,
    });
  });
  if (ids.size !== 1 || descriptors.some(field => !field.sourceColumn)) return null;
  const from = options.relation ?? extractSingleTable(options.sql, 'postgresql');
  const first = descriptors[0];
  if (!from || !first.sourceSchema || !first.sourceTable || !('schema' in from) ||
      ('table' in from ? from.table : from.name) !== first.sourceTable ||
      (from.schema ?? options.schema) !== first.sourceSchema) return null;
  const relation = options.relation ?? await readPgRelation(driver.query.bind(driver), first.sourceSchema, first.sourceTable);
  if (!relation) return null;
  const key = locateColumns(toPgTableMeta(relation));
  if (!key.length || key.some(column => !descriptors.some(field => field.sourceColumn === column.name))) return null;
  return { database: driver.database, schema: relation.schema, table: relation.name };
}
