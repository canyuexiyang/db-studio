import { describe, expect, it } from 'vitest';
import { defaultConnectionConfig } from '@dbstudio/core-connection';
import { ColumnarReader } from '@dbstudio/core-ipc-codec';
import { postgresDemo } from './demoPostgres';

describe('PostgreSQL 浏览器演示', () => {
  it('目录每次独立返回，同名表不会串 schema，数值与空二进制保真', () => {
    const config = defaultConnectionConfig({ type: 'postgresql', id: 'pg', user: 'demo' });
    const demo = postgresDemo(() => config);
    demo.connect(config.id);
    const one = demo.catalog(config.id).database!;
    const two = demo.catalog(config.id).database!;
    expect(one).not.toBe(two);
    expect(one.schemas[0].objects[0]).not.toBe(two.schemas[0].objects[0]);
    expect(one.schemas.map((schema) => schema.objects[0].name)).toEqual(['orders', 'orders']);
    const open = (schema: string) => new ColumnarReader(demo.openTable({
      connId: config.id, target: { database: 'demo', schema, table: 'orders' },
    }).payload);
    expect(open('public').decodeCell(0, 1)).not.toBe(open('audit').decodeCell(0, 1));
    expect(open('public').decodeCell(0, 2)).toBe('9007199254740993.01');
    expect(open('public').decodeCell(1, 5)).toEqual(new Uint8Array());
    expect(open('public').decodeCell(2, 5)).toBeNull();
  });

  it('写入计划一次性使用，切只读后拒绝确认，仅修改演示目标', () => {
    const config = defaultConnectionConfig({ type: 'postgresql', id: 'pg', user: 'demo' });
    const demo = postgresDemo(() => config);
    demo.connect(config.id);
    const target = { database: 'demo', schema: 'audit', table: 'orders' };
    const prepare = () => demo.prepare({
      mode: 'grid', connId: config.id, target, inserts: [], deletes: [],
      edits: [{ rowId: '0', column: 'note', oldValue: 'audit 示例', newValue: '改动', locate: 'pk', locateValues: [1] }],
    });
    expect(() => prepare()).toThrow('只读');
    config.readOnly = false;
    const preview = prepare();
    expect(preview.statements[0].sql).toContain('"audit"."orders"');
    expect(preview.statements[0].params).toContain('改动');
    config.readOnly = true;
    expect(() => demo.confirm(preview.planId!)).toThrow('只读');
    config.readOnly = false;
    const id = prepare().planId!;
    const result = demo.confirm(id);
    expect(result.committed).toBe(true);
    expect(result.results[0].info).toContain('演示');
    expect(() => demo.confirm(id)).toThrow('已失效');
    const valueAt = (schema: string) => new ColumnarReader(demo.openTable({
      connId: config.id, target: { ...target, schema },
    }).payload).decodeCell(0, 1);
    expect(valueAt('audit')).toBe('改动');
    expect(valueAt('public')).toBe('public 示例');
  });

  it('按 PostgreSQL 类型预演，写入冲突时按原键回读当前值并保留其他行', () => {
    const config = defaultConnectionConfig({ type: 'postgresql', id: 'pg', user: 'demo', readOnly: false });
    const demo = postgresDemo(() => config);
    demo.connect(config.id);
    const target = { database: 'demo', schema: 'audit', table: 'orders' };
    const edit = (rowId: string, id: number, oldValue: string, newValue: string) => ({
      rowId, column: 'note', oldValue, newValue, locate: 'pk' as const, locateValues: [id],
    });
    const prepare = (edits: ReturnType<typeof edit>[]) =>
      demo.prepare({ mode: 'grid', connId: config.id, target, edits, inserts: [], deletes: [] });
    const stale = prepare([edit('1', 2, '', '应回滚'), edit('0', 1, 'audit 示例', '待提交')]);
    expect(stale.statements[1]).toMatchObject({
      refId: '0', params: ['待提交', 1, 'audit 示例'], paramTypes: ['text', 'integer', 'text'],
      probe: { columns: ['id'], values: [1] },
    });
    expect(demo.confirm(prepare([edit('0', 1, 'audit 示例', '库中现值')]).planId!).committed).toBe(true);
    const result = demo.confirm(stale.planId!);
    expect(result).toMatchObject({ committed: false, outcome: 'conflict', conflicts: [{ index: 1, refId: '0' }] });
    const probe = (id: number) => new ColumnarReader(demo.openTable({
      connId: config.id, target, probe: { columns: ['id'], values: [id] },
    }).payload);
    const current = probe(1);
    expect(current.rowCount).toBe(1);
    expect(current.decodeCell(0, 1)).toBe('库中现值');
    expect(probe(2).decodeCell(0, 1)).toBe('');
    expect(probe(42).rowCount).toBe(0);
  });
});
