import { describe, expect, it } from 'vitest';
import { buildMutationPlan, isEditable, locateColumns, type EditWithLocate } from './index';
import { pgLocateKey, toPgTableMeta, type PgColumn, type PgIndex, type PgRelation } from '@dbstudio/core-schema-cache';
import { checkMutationStatement } from '@dbstudio/core-sql-guard';
import { buildWhere } from '@dbstudio/core-filter';
import { quotePgIdentifier, quotePgQualified } from '@dbstudio/core-sql-ident';

const column = (name: string, oid = 25, overrides: Partial<PgColumn> = {}): PgColumn => ({
  name, dataType: oid === 20 ? 'bigint' : 'text', nullable: false, comment: null, defaultValue: null,
  isPrimaryKey: false, isUnique: false, autoIncrement: false, charset: null, collation: null,
  postgres: { oid, attributeNumber: 1, typeKind: 'b', generated: false, insertable: true, updatable: true },
  ...overrides,
});
const index = (name: string, columns: (string | null)[], overrides: Partial<PgIndex> = {}): PgIndex => ({
  name, columns, primary: false, unique: true, valid: true, ready: true, immediate: true, partial: false, ...overrides,
});
const relation: PgRelation = {
  kind: 'table', name: 'A"B', schema: 'Sales.Data', oid: 1, estimatedRows: null, comment: null,
  columns: [column('tenant'), column('id', 20), column('note', 25, { nullable: true }), column('description')],
  indexes: [index('partial', ['id'], { partial: true }), index('null_key', ['note']), index('key', ['id', 'tenant'])],
  inherited: false, canInsert: true, canUpdate: true, canDelete: true,
};
const table = toPgTableMeta(relation);
const edit: EditWithLocate = {
  rowId: 'original', locate: 'unique', locateValues: ['9007199254740993', 'x'],
  column: 'note', oldValue: null, newValue: 'NULL',
};

describe('PostgreSQL 标识符与筛选', () => {
  it('保留原始分段，按 UTF-8 字节拒绝超长和无效标识符', () => {
    expect(quotePgQualified(['Sales.Data', 'A"B'])).toBe('"Sales.Data"."A""B"');
    expect(quotePgIdentifier('字'.repeat(21))).toBe('"' + '字'.repeat(21) + '"');
    expect(() => quotePgIdentifier('字'.repeat(21) + 'x')).toThrow('63 字节');
    expect(() => quotePgIdentifier('abcd', 3)).toThrow('3 字节');
    expect(() => quotePgIdentifier('a\uD800')).toThrow('无效');
  });

  it('保持参数顺序，区分空串与字面量 NULL，文本匹配转义通配字符', () => {
    const result = buildWhere({ groups: [{ id: 'filter', logic: 'AND', conditions: [
      { id: 'i', column: 'id', operator: 'between', value: '9007199254740993', value2: '9007199254740995' },
      { id: 't', column: 'note', operator: 'in', values: ['NULL', '', "a'"] },
      { id: 's', column: 'note', operator: 'contains', value: '%_a' },
      { id: 'n', column: 'note', operator: 'isNull' },
    ] }] }, { dialect: 'postgresql', columns: table.columns, startAt: 2 });
    expect(result.sql).toBe('("id" BETWEEN $2 AND $3 AND "note" IN ($4, $5, $6) AND "note" LIKE $7 AND "note" IS NULL)');
    expect(result.params).toEqual(['9007199254740993', '9007199254740995', 'NULL', '', "a'", '%\\%\\_a%']);
    expect(result.preview).toContain("'a'''");
  });
});

describe('PostgreSQL 可靠键与最小写入', () => {
  it('只接受完整可靠键，保留目录中的复合键顺序和普通表范围', () => {
    expect(isEditable(table)).toBe(true);
    expect(locateColumns(table).map((col) => col.name)).toEqual(['id', 'tenant']);
    expect(pgLocateKey({ ...relation, indexes: [...relation.indexes, index('primary', ['tenant', 'id'], { primary: true })] }))
      .toEqual({ kind: 'pk', columns: ['tenant', 'id'] });
    for (const forbidden of [
      index('expression', [null, 'id']), index('deferrable', ['id'], { immediate: false }),
      index('invalid', ['id'], { valid: false }), index('missing', ['unavailable', 'id']),
      index('not_ready', ['id'], { ready: false }), ...relation.indexes.slice(0, 2),
    ]) expect(isEditable(toPgTableMeta({ ...relation, indexes: [forbidden] }))).toBe(false);
    expect(isEditable(toPgTableMeta({ ...relation, inherited: true }))).toBe(false);
    expect(isEditable(toPgTableMeta({ ...relation, kind: 'partition' }))).toBe(false);
  });

  it('更新只绑定脏列，按原复合键定位并使用 IS NULL 核对原值', () => {
    const plan = buildMutationPlan('shop', table, { updates: [[edit]] });
    expect(plan.rejected).toEqual([]);
    const [statement] = plan.statements;
    expect(statement.sql).toBe('UPDATE "Sales.Data"."A""B" SET "note" = $1 WHERE "id" = $2 AND "tenant" = $3 AND "note" IS NULL RETURNING "id", "tenant"');
    expect(statement.params).toEqual(['NULL', '9007199254740993', 'x']);
    expect(statement.paramTypes).toEqual(['text', 'bigint', 'text']);
    expect(statement.probe).toEqual({ columns: ['id', 'tenant'], values: ['9007199254740993', 'x'] });
    expect(statement.summary?.target).toBe('"Sales.Data"."A""B"');
    expect(checkMutationStatement(statement.sql, 'postgresql').allowed).toBe(true);
    expect(buildMutationPlan('shop', table, { updates: [[{ ...edit, locateValues: ['1'] }]] }).statements).toEqual([]);
    expect(buildMutationPlan('shop', table, { updates: [[{ ...edit, valueKind: 'sql-expr', newValue: 'now()' }]] }).statements).toEqual([]);
    const changedKey = buildMutationPlan('shop', table, { updates: [[{ ...edit, column: 'tenant', oldValue: 'x', newValue: 'y' }]] }).statements[0];
    expect(changedKey.params).toEqual(['y', '9007199254740993', 'x']);
  });

  it('新增显式值并回填生成定位键，禁用全默认值新增和缺键删除', () => {
    const inserts = [{ tempId: 'new', values: { tenant: 'x', note: '' } }, { tempId: 'blank', blank: true, values: {} }];
    const generated = toPgTableMeta({ ...relation, columns: [relation.columns[0], { ...relation.columns[1], autoIncrement: true }, ...relation.columns.slice(2)] });
    const plan = buildMutationPlan('shop', generated, {
      inserts,
      deletes: [{ rowId: 'missing', locate: 'unique', locateValues: [null, 'x'] }],
    });
    expect(plan.statements[0].sql).toBe('INSERT INTO "Sales.Data"."A""B" ("tenant", "note") VALUES ($1, $2) RETURNING "id", "tenant"');
    expect(plan.statements[0].params).toEqual(['x', '']);
    expect(plan.statements[0].paramTypes).toEqual(['text', 'text']);
    expect(plan.statements[0].probe).toBeUndefined();
    expect(checkMutationStatement(plan.statements[0].sql, 'postgresql').allowed).toBe(true);
    expect(plan.rejected.map((item) => item.rowId)).toEqual(['missing', 'blank']);
  });

  it('有可靠定位键的表按实际操作权限逐项决定增删改', () => {
    const limited = toPgTableMeta({ ...relation, canUpdate: false });
    expect(isEditable(limited)).toBe(true);
    expect(locateColumns(limited).map((column) => column.name)).toEqual(['id', 'tenant']);
    const plan = buildMutationPlan('shop', limited, {
      updates: [[edit]],
      deletes: [{ rowId: 'delete-1', locate: 'unique', locateValues: [2, 'x'] }],
      inserts: [{ tempId: 'new', values: { id: 3, tenant: 'x', note: null } }],
    });
    expect(plan.statements.map((statement) => statement.kind)).toEqual(['delete', 'insert']);
    expect(plan.rejected[0]?.reason).toContain('UPDATE 权限');
    const noKey = toPgTableMeta({ ...relation, indexes: [], canUpdate: false });
    expect(isEditable(noKey)).toBe(false);
    expect(buildMutationPlan('shop', noKey, { inserts: [{ tempId: 'new', values: { id: 3 } }] }).statements).toEqual([]);
  });

  it('多列绑定按实际顺序记录目录格式化类型，探针只含完整原复合键', () => {
    const keyBytes = Uint8Array.of(0, 255);
    const keyInt = 9007199254740993n;
    const exact = toPgTableMeta({
      ...relation,
      columns: [
        column('Key', 17, { dataType: 'bytea' }), column('key', 20),
        column('amount', 1700, { dataType: 'numeric(38,12)', nullable: true }),
        column('note', 25, { nullable: true }),
      ],
      indexes: [index('case-sensitive', ['Key', 'key'], { primary: true })],
    });
    const locateValues = [keyBytes, keyInt];
    const [update, deletion] = buildMutationPlan('shop', exact, {
      updates: [[
        { ...edit, locateValues, column: 'amount', oldValue: '1.000000000000', newValue: null },
        { ...edit, locateValues, column: 'note', oldValue: null, newValue: '' },
      ]],
      deletes: [{ rowId: 'other', locate: 'pk', locateValues }],
    }).statements;
    expect(update.params).toEqual([null, '', keyBytes, keyInt.toString(), '1.000000000000']);
    expect(update.paramTypes).toEqual(['numeric(38,12)', 'text', 'bytea', 'bigint', 'numeric(38,12)']);
    expect(update.sql).toContain('"Key" = $3 AND "key" = $4 AND "amount" = $5 AND "note" IS NULL');
    const probe = { columns: ['Key', 'key'], values: [keyBytes, keyInt.toString()] };
    expect(update.probe).toEqual(probe);
    expect(deletion.params).toEqual(probe.values);
    expect(deletion.paramTypes).toEqual(['bytea', 'bigint']);
    expect(deletion.probe).toEqual(probe);
  });
});
