import type { ColumnMeta, TableMeta } from '@dbstudio/core-schema-cache';
import { isPgComparableColumn, pgLocateColumns } from '@dbstudio/core-schema-cache/postgresql';
import { quotePgIdentifier, quotePgQualified } from '@dbstudio/core-sql-ident';
import { buildChangeSummary, MutationError, type MutationInput, type MutationPlan, type PendingEdit, type SqlStatement } from './index';

function context(database: string, table: TableMeta, kind: SqlStatement['kind']) {
  const pg = table.postgres;
  const locateColumns = pgLocateColumns(table);
  const permitted = kind === 'update' ? pg?.canUpdate : kind === 'delete' ? pg?.canDelete : pg?.canInsert;
  if (!pg || locateColumns.length === 0) {
    throw new MutationError('此 PostgreSQL 表没有可靠定位键，网格为只读', 'NO_UNIQUE_KEY');
  }
  if (!permitted) throw new MutationError(`当前角色没有 PostgreSQL ${kind.toUpperCase()} 权限`, 'NO_TABLE_PERMISSION');
  const quote = (name: string) => quotePgIdentifier(name, pg.maxIdentifierLength);
  const target = quotePgQualified([pg.schema, table.name], pg.maxIdentifierLength);
  return {
    quote, target, locateColumns,
    summary: { database, table: table.name, schema: pg.schema, maxIdentifierLength: pg.maxIdentifierLength },
  };
}

function pgValue(value: unknown, column: ColumnMeta): unknown {
  if (value === null && column.nullable) return null;
  if (column.postgres?.oid === 17 && value instanceof Uint8Array) return value;
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean' && column.postgres?.oid === 16) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (typeof value === 'bigint') return value.toString();
  throw new MutationError(`列 ${column.name} 的值不能无损绑定到 PostgreSQL`, 'UNSUPPORTED_VALUE');
}

interface PgBindings {
  params: unknown[];
  paramTypes: string[];
}

function bind(bindings: PgBindings, column: ColumnMeta, value: unknown): string {
  const position = bindings.params.push(pgValue(value, column));
  bindings.paramTypes.push(column.dataType);
  return `$${position}`;
}

function locateWhere(
  columns: ColumnMeta[], values: unknown[] | undefined, quote: (name: string) => string, bindings: PgBindings,
) {
  if (values?.length !== columns.length || columns.length === 0 || values.some((value) => value == null)) {
    throw new MutationError('缺少完整的 PostgreSQL 原定位键', 'MISSING_LOCATE_VALUES');
  }
  const start = bindings.params.length;
  const conditions = columns.map((column, index) => `${quote(column.name)} = ${bind(bindings, column, values[index])}`);
  const probe = { columns: columns.map((column) => column.name), values: bindings.params.slice(start) };
  return { conditions, probe };
}

export function buildPgUpdate(database: string, table: TableMeta, edits: PendingEdit[]): SqlStatement {
  if (edits.length === 0) throw new MutationError('没有待更新的单元格', 'EMPTY_EDIT');
  const { quote, target, locateColumns, summary } = context(database, table, 'update');
  const locateValues = edits[0].locateValues;
  const bindings: PgBindings = { params: [], paramTypes: [] };
  const editedNames = new Set<string>();
  const columns = edits.map((edit) => {
    const column = table.columns.find((entry) => entry.name === edit.column);
    if (!column?.postgres?.updatable || column.postgres.generated || !isPgComparableColumn(column)) {
      throw new MutationError(`列 ${edit.column} 无更新权限或不支持原值比较`, 'COLUMN_NOT_EDITABLE');
    }
    if (edit.invalid || edit.valueKind === 'sql-expr' || editedNames.has(edit.column)) {
      throw new MutationError(`列 ${edit.column} 的编辑值无效`, 'UNSUPPORTED_VALUE');
    }
    editedNames.add(edit.column);
    return column;
  });
  const set = columns.map((column, index) => `${quote(column.name)} = ${bind(bindings, column, edits[index].newValue)}`);
  const { conditions, probe } = locateWhere(locateColumns, locateValues, quote, bindings);
  for (const [index, column] of columns.entries()) {
    // 变更定位键时，WHERE 中已有该列的原值。
    if (locateColumns.includes(column)) continue;
    const original = edits[index].oldValue;
    conditions.push(original === null
      ? `${quote(column.name)} IS NULL`
      : `${quote(column.name)} = ${bind(bindings, column, original)}`);
  }
  const returning = locateColumns.map((column) => quote(column.name));
  return {
    sql: `UPDATE ${target} SET ${set.join(', ')} WHERE ${conditions.join(' AND ')} RETURNING ${returning.join(', ')}`,
    ...bindings,
    probe,
    kind: 'update',
    refId: edits[0].rowId ?? undefined,
    setParamCount: set.length,
    summary: buildChangeSummary({
      ...summary, kind: 'update', locateColumns: probe.columns, locateValues, changes: edits,
    }),
  };
}

export function buildPgMutationPlan(database: string, table: TableMeta, input: MutationInput): MutationPlan {
  const statements: SqlStatement[] = [];
  const rejected: MutationPlan['rejected'] = [];
  for (const edits of input.updates ?? []) {
    if (edits.length === 0) continue;
    try {
      statements.push(buildPgUpdate(database, table, edits));
    } catch (error) {
      for (const edit of edits) {
        rejected.push({ rowId: edit.rowId, column: edit.column, reason: edit.invalid?.reason ?? String(error instanceof Error ? error.message : error) });
      }
    }
  }
  for (const row of input.deletes ?? []) {
    try {
      const { quote, target, locateColumns, summary } = context(database, table, 'delete');
      const bindings: PgBindings = { params: [], paramTypes: [] };
      const { conditions, probe } = locateWhere(locateColumns, row.locateValues, quote, bindings);
      statements.push({
        sql: `DELETE FROM ${target} WHERE ${conditions.join(' AND ')}`,
        ...bindings,
        probe,
        kind: 'delete',
        refId: row.rowId,
        summary: buildChangeSummary({
          ...summary, kind: 'delete', locateColumns: probe.columns, locateValues: row.locateValues,
        }),
      });
    } catch (error) {
      rejected.push({ rowId: row.rowId, column: '*', reason: String(error instanceof Error ? error.message : error) });
    }
  }
  for (const row of input.inserts ?? []) {
    try {
      const { quote, target, locateColumns, summary } = context(database, table, 'insert');
      const bindings: PgBindings = { params: [], paramTypes: [] };
      const values: string[] = [];
      const changes: { column: string; oldValue: null; newValue: unknown }[] = [];
      for (const [name, value] of Object.entries(row.values)) {
        const column = table.columns.find((entry) => entry.name === name);
        if (column?.autoIncrement && value == null) continue;
        if (!column?.postgres?.insertable || column.postgres.generated || !isPgComparableColumn(column)
          || row.valueKinds?.[name] === 'sql-expr') {
          throw new MutationError(`不可向 PostgreSQL 列 ${name} 写入该值`, 'COLUMN_NOT_EDITABLE');
        }
        values.push(bind(bindings, column, value));
        changes.push({ column: name, oldValue: null, newValue: value });
      }
      if (changes.length === 0) throw new MutationError('至少显式填写一个可插入的值', 'EMPTY_EDIT');
      const names = changes.map((change) => quote(change.column));
      const returns = new Set(locateColumns);
      for (const column of table.columns) {
        if (column.autoIncrement || column.postgres?.generated) returns.add(column);
      }
      const returning = Array.from(returns, (column) => quote(column.name));
      statements.push({
        sql: `INSERT INTO ${target} (${names.join(', ')}) VALUES (${values.join(', ')}) RETURNING ${returning.join(', ')}`,
        ...bindings,
        kind: 'insert',
        refId: row.tempId,
        setParamCount: values.length,
        summary: buildChangeSummary({ ...summary, kind: 'insert', changes }),
      });
    } catch (error) {
      rejected.push({ rowId: row.tempId, column: '*', reason: String(error instanceof Error ? error.message : error) });
    }
  }
  return { statements, rejected };
}
