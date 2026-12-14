import type { ColumnMeta, TableMeta } from './index';

export interface PgColumnDetails {
  oid: number;
  attributeNumber: number;
  typeKind: string;
  generated: boolean;
  insertable: boolean;
  updatable: boolean;
  enumValues?: string[];
}

export interface PgColumn extends ColumnMeta {
  postgres: PgColumnDetails;
}

export interface PgIndex {
  name: string;
  primary: boolean;
  unique: boolean;
  valid: boolean;
  ready: boolean;
  immediate: boolean;
  partial: boolean;
  /** 只含索引键列。表达式用 null 表示，INCLUDE 列由目录查询排除。 */
  columns: (string | null)[];
}

export interface PgRelation {
  kind: 'table' | 'partitionedTable' | 'partition' | 'view' | 'materializedView';
  name: string;
  schema: string;
  oid: number;
  comment: string | null;
  estimatedRows: number | null;
  columns: PgColumn[];
  indexes: PgIndex[];
  inherited: boolean;
  canInsert: boolean;
  canUpdate: boolean;
  canDelete: boolean;
  maxIdentifierLength?: number;
}

export interface PgOtherObject {
  kind: 'sequence' | 'type' | 'domain' | 'function' | 'procedure' | 'trigger';
  name: string;
  schema: string;
  oid: number;
  comment?: string | null;
  signature?: string;
  table?: string;
}

export type PgObject = PgRelation | PgOtherObject;

export interface PgSchema {
  name: string;
  objects: PgObject[];
}

export interface PgExtension {
  name: string;
  schema: string;
  version: string;
}

export interface PgDatabase {
  name: string;
  schemas: PgSchema[];
  extensions?: PgExtension[];
}

export interface PgKey {
  kind: 'pk' | 'unique';
  columns: string[];
}

export interface PgTableDetails {
  schema: string;
  oid: number;
  key: PgKey | null;
  canInsert: boolean;
  canUpdate: boolean;
  canDelete: boolean;
  maxIdentifierLength?: number;
}

export interface PgTableMeta extends TableMeta {
  postgres: PgTableDetails;
  columns: PgColumn[];
}

/** 这些类型可接收保真原值，并支持等值冲突检测。 */
const comparableOids = new Set([16, 17, 18, 19, 20, 21, 23, 25, 26, 1042, 1043, 1082, 1083, 1114, 1184, 1186, 1266, 1700, 2950, 3802]);

export function isPgComparableColumn(column: ColumnMeta): boolean {
  const pg = column.postgres;
  return !!pg && ((pg.typeKind === 'b' && comparableOids.has(pg.oid)) || pg.typeKind === 'e');
}

export function pgLocateKey(relation: PgRelation): PgKey | null {
  if (relation.kind !== 'table' || relation.inherited) return null;
  const columns = new Map(relation.columns.map((column) => [column.name, column]));
  const candidates: PgKey[] = [];
  for (const index of relation.indexes) {
    if (!index.unique || !index.valid || !index.ready || !index.immediate || index.partial || index.columns.length === 0
      || new Set(index.columns).size !== index.columns.length) continue;
    const keyColumns: string[] = [];
    for (const name of index.columns) {
      const column = name == null ? undefined : columns.get(name);
      if (!column || column.nullable || !isPgComparableColumn(column)) break;
      keyColumns.push(column.name);
    }
    if (keyColumns.length !== index.columns.length) continue;
    if (index.primary) return { kind: 'pk', columns: keyColumns };
    candidates.push({ kind: 'unique', columns: keyColumns });
  }
  return candidates[0] ?? null;
}

export function pgLocateColumns(table: TableMeta): ColumnMeta[] {
  const columns: ColumnMeta[] = [];
  for (const name of table.postgres?.key?.columns ?? []) {
    const column = table.columns.find((entry) => entry.name === name);
    if (!column || column.nullable || !isPgComparableColumn(column)) return [];
    columns.push(column);
  }
  return columns;
}

export function toPgTableMeta(relation: PgRelation): PgTableMeta {
  const key = pgLocateKey(relation);
  return {
    name: relation.name,
    kind: relation.kind === 'view' || relation.kind === 'materializedView' ? 'view' : 'table',
    comment: relation.comment,
    estimatedRows: relation.estimatedRows,
    engine: null,
    collation: null,
    columns: relation.columns.map((column) => ({
      ...column,
      isPrimaryKey: key?.kind === 'pk' && key.columns.includes(column.name),
      isUnique: key?.kind === 'unique' && key.columns.length === 1 && key.columns[0] === column.name,
    })),
    postgres: {
      schema: relation.schema,
      oid: relation.oid,
      key,
      canInsert: key !== null && relation.canInsert,
      canUpdate: key !== null && relation.canUpdate,
      canDelete: key !== null && relation.canDelete,
      maxIdentifierLength: relation.maxIdentifierLength,
    },
  };
}
