import type { ConnectionConfig } from '@dbstudio/core-connection';
import { buildWhere, filterValueError, isConditionActive, type FilterCondition, type FilterGroup, type LogicOp } from '@dbstudio/core-filter';
import { encodeColumnar, TypeCode, type CellValue } from '@dbstudio/core-ipc-codec';
import { buildMutationPlan, type EditWithLocate, type MutationPlan, type SqlStatement } from '@dbstudio/core-mutation';
import type { PgColumn, PgRelation } from '@dbstudio/core-schema-cache';
import { toPgTableMeta } from '@dbstudio/core-schema-cache/postgresql';
import { quotePgQualified } from '@dbstudio/core-sql-ident';
import { compareBytes, parseDemoBytea } from './demoPgBytea';
import { compareDemoJsonb, parseDemoJsonb } from './demoPgJsonb';
import { compareDemoNumbers, parseDemoNumber } from './demoPgNumber';
import { compareDemoTimestamps, parseDemoTimestamp } from './demoPgTimestamp';
import type {
  PgConfirmMutationResult, PgObjectInfoRequest, PgOpenTableRequest, PgPrepareMutationRequest,
  PgRunQueryRequest, PgTableTarget, QueryOutcomeDto,
} from '@dbstudio/shared-ipc';

const SCHEMAS = ['public', 'audit'];
const TABLE = 'orders';
const PROBE_LIMIT = 2;
export const DEMO_PG_VERSION = 'PostgreSQL 16（演示数据）';

const columns: PgColumn[] = (
  [['id', 'integer', 23], ['note', 'text', 25], ['amount', 'numeric', 1700],
    ['created_at', 'timestamp with time zone', 1184], ['data', 'jsonb', 3802], ['bytes', 'bytea', 17]] as const
).map(([name, dataType, oid], index) => ({
  name, dataType, nullable: index > 0, defaultValue: null, comment: null, isPrimaryKey: index === 0,
  isUnique: index === 0, autoIncrement: false, charset: null, collation: null,
  postgres: { oid, attributeNumber: index + 1, typeKind: 'b', generated: false, insertable: true, updatable: true },
}));

function relation(schema: string, estimatedRows: number): PgRelation {
  return {
    schema, name: TABLE, oid: SCHEMAS.indexOf(schema) + 101, kind: 'table', comment: 'PostgreSQL 浏览器演示数据',
    estimatedRows, columns: structuredClone(columns), inherited: false, canInsert: true, canUpdate: true, canDelete: true,
    indexes: [{ name: 'orders_pkey', primary: true, unique: true, valid: true, ready: true, immediate: true, partial: false, columns: ['id'] }],
  };
}

function seed(schema: string): CellValue[][] {
  return [
    [1, `${schema} 示例`, '9007199254740993.01', '2026-12-14 01:02:03.123456+00', '{"demo":true}', new Uint8Array([0, 255])],
    [2, '', '21.02', null, '{}', new Uint8Array()],
    [3, null, null, null, null, null],
  ];
}

function byteaCell(cell: NonNullable<CellValue>): Uint8Array {
  return cell instanceof Uint8Array ? cell : parseDemoBytea(String(cell));
}

function matches(cell: CellValue, criterion: FilterCondition): boolean {
  const { operator, value = '' } = criterion;
  switch (operator) {
    case 'isNull': return cell === null;
    case 'isNotNull': return cell !== null;
    case 'eq':
    case 'ne': {
      if (cell === null) return false;
      const equal = String(cell) === value;
      return operator === 'eq' ? equal : !equal;
    }
    case 'in':
    case 'notIn': {
      if (cell === null) return false;
      const found = (criterion.values ?? []).includes(String(cell));
      return operator === 'in' ? found : !found;
    }
    // 真实 PostgreSQL 查询已转义 LIKE 通配符，演示直接比较输入原文。
    case 'contains': return cell !== null && String(cell).includes(value);
    case 'notContains': return cell !== null && !String(cell).includes(value);
    case 'startsWith': return cell !== null && String(cell).startsWith(value);
    case 'endsWith': return cell !== null && String(cell).endsWith(value);
    default: throw new Error('演示数据支持等值、清单、文本匹配和 NULL 筛选');
  }
}

// SQL 中 AND 优先于 OR。先合并连续的 AND 条件，再将各段按 OR 连接。
// undefined 表示无生效条件，跳过该项及其连接符。每项仍需检查，不能短路掩盖错误。
function combine<T>(
  items: readonly T[],
  join: (item: T) => LogicOp | undefined,
  evaluate: (item: T) => boolean | undefined,
  joinAllPrevious?: (item: T) => boolean,
): boolean | undefined {
  let previous = false;
  let current: boolean | undefined;
  for (const item of items) {
    const hit = evaluate(item);
    if (hit === undefined) continue;
    if (current === undefined) current = hit;
    else if (join(item) === 'OR') {
      previous ||= current;
      current = hit;
    } else if (joinAllPrevious?.(item)) {
      // 快筛 AND 作用于之前所有 OR 分支，不能只限制最后一个分支。
      current = (previous || current) && hit;
      previous = false;
    } else current &&= hit;
  }
  return previous || current;
}

function orderedPredicate<T>(
  criterion: FilterCondition,
  key: (text: string) => T,
  compare: (a: T, b: T) => number,
  readCell: (cell: NonNullable<CellValue>) => T = cell => key(String(cell)),
) {
  const { operator, value = '', value2 = '' } = criterion;
  const inputs = operator === 'in' || operator === 'notIn' ? criterion.values ?? []
    : operator === 'between' ? [value, value2] : [value];
  // 发起查询时校验全部参数。即使表为空、清单首项已匹配，也不能忽略后面的非法输入。
  const targets = inputs.map(key);
  return (cell: CellValue) => {
    if (cell === null) return false;
    const current = readCell(cell);
    if (operator === 'in' || operator === 'notIn') {
      const found = targets.some(target => compare(current, target) === 0);
      return operator === 'in' ? found : !found;
    }
    const order = compare(current, targets[0]);
    switch (operator) {
      case 'eq': return order === 0;
      case 'ne': return order !== 0;
      case 'gt': return order > 0;
      case 'gte': return order >= 0;
      case 'lt': return order < 0;
      case 'lte': return order <= 0;
      case 'between': return order >= 0 && compare(current, targets[1]) <= 0;
      default: throw new Error('演示数值列不支持该筛选条件');
    }
  };
}

function prepareGroup(group: FilterGroup) {
  const conditions = (group.conditions ?? []).filter(isConditionActive).map(item => {
    const index = columns.findIndex(col => col.name === item.column);
    if (index < 0) throw new Error('演示表中找不到筛选列');
    const oid = columns[index].postgres.oid;
    let test: (cell: CellValue) => boolean;
    if (item.operator === 'isNull' || item.operator === 'isNotNull') {
      test = cell => matches(cell, item);
    } else if (oid === 17) {
      // 与正式绑定一致，显式十六进制只转换单值，清单项各自按 bytea 文本解析。
      const criterion = item.exactValue === 'hex' ? { ...item, value: '\\x' + (item.value ?? '') } : item;
      test = orderedPredicate(criterion, parseDemoBytea, compareBytes, byteaCell);
    } else if (oid === 23 || oid === 1700) {
      test = orderedPredicate(item, text => parseDemoNumber(text, oid), compareDemoNumbers);
    } else if (oid === 1184) {
      test = orderedPredicate(item, parseDemoTimestamp, compareDemoTimestamps);
    } else if (oid === 3802) {
      test = orderedPredicate(item, parseDemoJsonb, compareDemoJsonb);
    } else if (oid === 25 && ['gt', 'gte', 'lt', 'lte', 'between'].includes(item.operator)) {
      // 与排序共用 UTF-8 字节序。查询边界只编码一次，避免按 UTF-16 比较补充平面字符。
      const utf8 = new TextEncoder();
      test = orderedPredicate(item, text => utf8.encode(text), compareBytes);
    } else {
      test = cell => matches(cell, item);
    }
    return { index, test, logic: item.logic ?? group.logic };
  });
  return { join: group.join, joinAllPrevious: group.joinAllPrevious, conditions };
}

function prepareFilter(filter: NonNullable<PgOpenTableRequest['filter']>) {
  // 先预解析类型，保留具体的输入错误，再用正式编译器统一检查操作符、绑定与实际使用的连接符。
  const groups = (filter.groups ?? []).map(prepareGroup);
  try {
    return buildWhere(filter, { dialect: 'postgresql', columns }).sql ? groups : null;
  } catch {
    throw new Error('PostgreSQL 演示筛选无效，请检查列、操作符、输入值和连接符');
  }
}

function integerKey(value: unknown): number {
  if (typeof value !== 'string' && typeof value !== 'bigint' && !Number.isSafeInteger(value)) {
    throw new Error('主键值无法无损绑定');
  }
  // int4 已校验范围且最多十位，补回解析时去掉的末尾零。负零也统一为整数 0。
  const { rank, digits, point } = parseDemoNumber(String(value), 23);
  return rank * Number(digits.padEnd(point, '0'));
}

function originalKey({ probe, offset, orderBy, filter, limit }: PgOpenTableRequest): number {
  if (offset !== undefined || orderBy !== undefined || filter !== undefined || (limit !== undefined && limit !== PROBE_LIMIT)) {
    throw new Error('按键回读只接受完整定位键，不能混用筛选、排序或分页');
  }
  if (!probe || !Array.isArray(probe.columns) || !Array.isArray(probe.values)
      || probe.columns.length !== 1 || probe.columns[0] !== 'id' || probe.values.length !== 1) {
    throw new Error('演示回读需要完整的原始主键 id，请刷新表结构');
  }
  try {
    return integerKey(probe.values[0]);
  } catch {
    throw new Error('演示回读的原始主键无效，请检查 integer 类型和范围');
  }
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    return a.length === b.length && a.every((byte, index) => byte === b[index]);
  }
  return a === b;
}

function orderRows(rows: CellValue[][], orderBy: PgOpenTableRequest['orderBy']): CellValue[][] {
  // 与 buildPgOpenTable 一致，重复列只更新方向，保留第一次指定的排序优先级。
  if (orderBy != null && !Array.isArray(orderBy)) throw new Error('排序格式无效');
  const order = new Map<number, 'ASC' | 'DESC'>();
  for (const item of orderBy ?? []) {
    const index = columns.findIndex(column => column.name === item?.column);
    if (index < 0 || (item.direction !== 'ASC' && item.direction !== 'DESC')) throw new Error('排序列或方向无效');
    order.set(index, item.direction);
  }
  // 演示表的主键 id 位于第 0 列。
  if (!order.has(0)) order.set(0, 'ASC');

  // 每行每个排序键只转换一次，比较时不重复解析长小数或编码文本。
  const utf8 = new TextEncoder();
  const comparators = Array.from(order, ([index, direction]) => {
    const oid = columns[index].postgres.oid;
    function byKey<T>(key: (cell: NonNullable<CellValue>) => T, compare: (a: T, b: T) => number) {
      const values = rows.map(row => row[index] === null ? null : key(row[index]));
      const sign = direction === 'ASC' ? 1 : -1;
      return (left: number, right: number) => {
        const a = values[left], b = values[right];
        // 默认升序 NULL 在后，降序 NULL 在前。两个 NULL 继续比较下一列。
        if (a === null) return b === null ? 0 : sign;
        return b === null ? -sign : sign * compare(a, b);
      };
    }
    if (oid === 23 || oid === 1700) return byKey(cell => parseDemoNumber(String(cell), oid), compareDemoNumbers);
    if (oid === 17) return byKey(byteaCell, compareBytes);
    if (oid === 1184) return byKey(cell => parseDemoTimestamp(String(cell)), compareDemoTimestamps);
    if (oid === 3802) return byKey(cell => parseDemoJsonb(String(cell)), compareDemoJsonb);
    // 文本按 UTF-8 的 C 排序规则比较。
    return byKey(cell => cell instanceof Uint8Array ? cell : utf8.encode(String(cell)), compareBytes);
  });
  const positions = rows.map((_, index) => index);
  positions.sort((left, right) => {
    for (const compare of comparators) {
      const result = compare(left, right);
      if (result) return result;
    }
    return 0;
  });
  return positions.map(index => rows[index]);
}

function outcome(database: string, queryId: string | null, payload: QueryOutcomeDto['payload'], kind: QueryOutcomeDto['statementKind'] = 'select', affectedRows = payload.rowCount): QueryOutcomeDto {
  return {
    payload, rowCount: payload.rowCount, affectedRows, elapsedMs: 1, insertId: null, statementKind: kind,
    info: '仅在浏览器演示数据中运行', warnings: 0, cancelled: false, truncated: false, queryId,
    currentDatabase: database, postgres: { command: kind.toUpperCase(), rowCount: affectedRows, schema: null },
  };
}

type GridRequest = Extract<PgPrepareMutationRequest, { mode: 'grid' }>;

// buildMutationPlan 已检查列权限、可绑定类型及可空性。只转换演示执行快照，保留草稿和预演参数原文。
function prepareCellValues(request: GridRequest, rejected: MutationPlan['rejected']) {
  function checked(rowId: string | null, name: string, value: unknown) {
    if (value === null || name === 'id') return value;
    const column = columns.find(item => item.name === name)!;
    if (value instanceof Uint8Array) return value;
    const text = String(value);
    try {
      switch (column.postgres.oid) {
        case 17: return parseDemoBytea(text);
        case 25: {
          if (filterValueError(text, true)) {
            rejected.push({ rowId, column: name, reason: '文本不能包含空字符或不完整的 Unicode 字符，请修正后重试' });
          }
          break;
        }
        case 1700: parseDemoNumber(text, 1700); break;
        case 1184: parseDemoTimestamp(text); break;
        case 3802: parseDemoJsonb(text); break;
      }
    } catch {
      rejected.push({ rowId, column: name, reason: `输入不符合 ${column.dataType} 类型要求，请检查格式和范围` });
    }
    // 数值、时间戳和 JSON 沿用文本回读，避免经过 JS 数字、日期或对象损失精度。
    return text;
  }

  for (const edit of request.edits) edit.newValue = checked(edit.rowId, edit.column, edit.newValue);
  for (const row of request.inserts) {
    for (const [name, value] of Object.entries(row.values)) row.values[name] = checked(row.tempId, name, value);
  }
}

// 预演与确认都检查主键。原定位键始终指向原行，约束则按 UPDATE、DELETE、INSERT 顺序即时生效。
function planPrimaryKeys(request: GridRequest, rows: CellValue[][]) {
  const ids = new Map<GridRequest['edits'][number] | GridRequest['inserts'][number], number>();
  if (!request.inserts.length && !request.edits.some(edit => edit.column === 'id')) return { ids };
  const occupied = new Set(rows.map(row => String(row[0])));
  const moved = new Map<string, string>();
  function reserve(value: unknown, rowId: string | null) {
    let id: number;
    try {
      id = integerKey(value);
    } catch {
      return { rowId, column: 'id', reason: '主键不符合 integer 格式或超出范围' };
    }
    if (occupied.has(String(id))) return { rowId, column: 'id', reason: '主键重复，id 已存在' };
    occupied.add(String(id));
    return id;
  }
  for (const edit of request.edits) {
    if (edit.column !== 'id') continue;
    const original = String(edit.locateValues?.[0]);
    occupied.delete(moved.get(original) ?? original);
    const id = reserve(edit.newValue, edit.rowId);
    if (typeof id !== 'number') return { rejected: id, kind: 'update' as const };
    moved.set(original, String(id));
    ids.set(edit, id);
  }
  for (const deletion of request.deletes) {
    const original = String(deletion.locateValues[0]);
    occupied.delete(moved.get(original) ?? original);
  }
  for (const insertion of request.inserts) {
    const id = reserve(insertion.values.id, insertion.tempId);
    if (typeof id !== 'number') return { rejected: id, kind: 'insert' as const };
    ids.set(insertion, id);
  }
  return { ids };
}

/**
 * PostgreSQL 演示目录与草稿回放都在浏览器内存中。保存连接只添加配置，首次连接才创建数据。
 */
export function postgresDemo(connection: (id: string) => ConnectionConfig | undefined) {
  const databases = new Map<string, string>();
  const tables = new Map<string, CellValue[][]>();
  const plans = new Map<string, { request: GridRequest; statements: SqlStatement[] }>();
  const key = (id: string, target: PgTableTarget) => JSON.stringify([id, target.database, target.schema]);
  const selected = (id: string, database: string) => {
    if (databases.get(id) !== database) throw new Error('请切换到此 PostgreSQL 演示库');
  };
  const initialDb = (config: ConnectionConfig) => config.defaultDatabase || config.user;
  const configOf = (id: string) => {
    const config = connection(id);
    if (config?.type !== 'postgresql') throw new Error('找不到 PostgreSQL 演示连接');
    return config;
  };
  const requireWritable = (id: string) => {
    const config = configOf(id);
    if (config.readOnly) throw new Error('PostgreSQL 演示连接为只读');
    return config;
  };
  const rowsFor = (id: string, target: PgTableTarget) => {
    selected(id, target.database);
    if (!SCHEMAS.includes(target.schema) || target.table !== TABLE) throw new Error('找不到该 PostgreSQL 演示表');
    const tableKey = key(id, target);
    const rows = tables.get(tableKey) ?? seed(target.schema);
    tables.set(tableKey, rows);
    return rows;
  };
  const readSql = (req: PgRunQueryRequest): PgTableTarget => {
    selected(req.connId, req.database);
    for (const schema of SCHEMAS) {
      const target = { database: req.database, schema, table: TABLE };
      const qualified = quotePgQualified([schema, TABLE]);
      const text = req.sql.trim().replace(/;$/, '').trimEnd();
      if (text === `SELECT * FROM ${qualified}` || text === `SELECT * FROM ${qualified} LIMIT 100`) return target;
    }
    throw new Error('演示编辑器支持对象菜单生成的 SELECT，写入请在网格中预演');
  };
  const clearPlans = (id: string) => {
    for (const [planId, { request }] of plans) if (request.connId === id) plans.delete(planId);
  };
  const openTable = (req: PgOpenTableRequest) => {
    const rows = rowsFor(req.connId, req.target);
    const { database, schema } = req.target;
    let view = rows;
    let estimatedRows: number | null = rows.length;
    const probing = req.probe !== undefined;
    if (probing) {
      const id = originalKey(req);
      view = rows.filter(row => row[0] === id);
      estimatedRows = null;
    } else {
      const groups = req.filter == null ? null : prepareFilter(req.filter);
      if (groups) {
        view = rows.filter(row => combine(groups, group => group.join, group =>
          combine(group.conditions, item => item.logic, item => item.test(row[item.index])),
          group => group.joinAllPrevious === true,
        ) ?? true);
        estimatedRows = null;
      }
      view = orderRows(view, req.orderBy);
    }
    const offset = probing || !Number.isSafeInteger(req.offset) ? 0 : Math.max(0, req.offset!);
    const limit = probing ? PROBE_LIMIT : Number.isSafeInteger(req.limit) ? Math.max(0, Math.min(200_000, req.limit!)) : 3000;
    const payload = encodeColumnar(view.slice(offset, offset + limit), columns.map((column) => ({
      name: column.name, typeCode: TypeCode.NULL, sourceDatabase: database, sourceTable: TABLE,
      sourceSchema: schema, sourceColumn: column.name,
    })));
    return {
      ...outcome(database, req.queryId ?? null, payload), hasMore: view.length > offset + limit,
      source: { database, table: TABLE, schema }, snapshotQueryId: crypto.randomUUID(), capturedAt: Date.now(),
      estimatedRows, stableOrder: true, table: toPgTableMeta(relation(schema, rows.length)),
    };
  };
  return {
    connect(id: string, database = initialDb(configOf(id))) {
      clearPlans(id);
      databases.set(id, database);
      return { state: 'connected' as const, serverVersion: DEMO_PG_VERSION, elapsedMs: 1, currentDatabase: database };
    },
    disconnect(id: string) { clearPlans(id); databases.delete(id); },
    clearPlans,
    forget(id: string) {
      for (const rowKey of tables.keys()) if ((JSON.parse(rowKey) as string[])[0] === id) tables.delete(rowKey);
    },
    catalog(id: string) {
      const db = initialDb(configOf(id));
      const name = databases.get(id);
      return {
        databases: name ? [db, db === 'archive' ? 'workspace' : 'archive'] : [],
        activeDatabase: name ?? null,
        database: name ? { name, schemas: SCHEMAS.map((schema) => ({
          name: schema, objects: [relation(schema, rowsFor(id, { database: name, schema, table: TABLE }).length)],
        })) } : null,
        capturedAt: name ? Date.now() : null, fromCache: false,
      };
    },
    openTable,
    objectInfo(req: PgObjectInfoRequest) {
      const rows = rowsFor(req.connId, { database: req.database, schema: req.schema, table: TABLE });
      const object = relation(req.schema, rows.length);
      if (object.oid !== req.oid || object.kind !== req.kind) throw new Error('找不到该 PostgreSQL 演示对象');
      return { object, definition: null };
    },
    runQuery(req: PgRunQueryRequest) {
      return openTable({ connId: req.connId, target: readSql(req), queryId: req.queryId ?? undefined, limit: 100 });
    },
    prepare(req: PgPrepareMutationRequest) {
      const { connId } = req;
      const { group, colorTag } = configOf(connId);
      const environment = { group, colorTag };
      if (req.mode === 'editor') {
        readSql(req);
        return { planId: null, statements: [], rejected: [], environment };
      }
      requireWritable(connId);
      const rows = rowsFor(connId, req.target);
      const table = toPgTableMeta(relation(req.target.schema, rows.length));
      const byRow = new Map<string | null, EditWithLocate[]>();
      for (const edit of req.edits) {
        const group = byRow.get(edit.rowId) ?? [];
        group.push({ ...edit, locateValues: edit.locateValues ?? [] });
        byRow.set(edit.rowId, group);
      }
      const plan = buildMutationPlan(req.target.database, table, {
        updates: [...byRow.values()], inserts: req.inserts, deletes: req.deletes,
      });
      if (!plan.rejected.length) {
        const keys = planPrimaryKeys(req, rows);
        if (keys.rejected) plan.rejected.push(keys.rejected);
      }
      let planId: string | null = null;
      if (!plan.rejected.length && plan.statements.length) {
        const pending = structuredClone({ request: req, statements: plan.statements });
        prepareCellValues(pending.request, plan.rejected);
        // 类型错误时整批不可执行，拒绝信息只保留行、列和原因，不附带原始参数或摘要。
        if (plan.rejected.length) return { planId, environment, rejected: plan.rejected, statements: [] };
        planId = crypto.randomUUID();
        plans.set(planId, pending);
      }
      return {
        planId, environment, rejected: plan.rejected,
        statements: plan.statements.map((statement) => ({ ...statement, target: { ...req.target } })),
      };
    },
    confirm(planId: string): PgConfirmMutationResult {
      const pending = plans.get(planId);
      plans.delete(planId);
      if (!pending) throw new Error('PostgreSQL 演示预演已失效');
      const { request: plan, statements } = pending;
      requireWritable(plan.connId);
      const rows = rowsFor(plan.connId, plan.target).map((row) => row.slice());
      const completed = { outcome: 'ok', committed: true, completed: 0, results: [], returned: [], conflicts: [] } satisfies PgConfirmMutationResult;
      const byId = new Map(rows.map((row) => [String(row[0]), row]));
      const find = (value: unknown) => byId.get(String(value));
      const conflict = (kind: SqlStatement['kind'], refId: string | null, reason = '演示数据已变化，草稿仍在网格中'): PgConfirmMutationResult => {
        const index = statements.findIndex((statement) => statement.kind === kind && statement.refId === (refId ?? undefined));
        return {
          ...completed, outcome: 'conflict', committed: false,
          conflicts: [{
            index, kind, refId: refId ?? undefined, expect: 'one', actual: 0, outcome: 'conflict',
            executedBefore: index, reason, sql: statements[index].sql,
          }],
        };
      };
      const keys = planPrimaryKeys(plan, rows);
      if (keys.rejected) return conflict(keys.kind, keys.rejected.rowId, keys.rejected.reason);
      for (const edit of plan.edits) {
        const row = find(edit.locateValues?.[0]);
        const col = columns.findIndex((c) => c.name === edit.column);
        if (!row || col < 0 || !sameValue(row[col], edit.oldValue)) return conflict('update', edit.rowId);
        row[col] = col === 0 ? keys.ids.get(edit)! : edit.newValue as CellValue;
      }
      for (const deletion of plan.deletes) {
        const index = rows.indexOf(find(deletion.locateValues[0]) ?? []);
        if (index < 0) return conflict('delete', deletion.rowId);
        rows.splice(index, 1);
      }
      for (const insertion of plan.inserts) {
        rows.push([keys.ids.get(insertion)!, ...columns.slice(1).map((column) => (insertion.values[column.name] ?? null) as CellValue)]);
      }
      tables.set(key(plan.connId, plan.target), rows);
      const count = statements.length;
      return { ...completed, completed: count, results: [outcome(plan.target.database, null,
        encodeColumnar([], []), 'other', count)] };
    },
    discard(planId: string) { return plans.delete(planId); },
  };
}
