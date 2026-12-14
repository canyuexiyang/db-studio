import { expect, it } from 'vitest';
import { encodeColumnar } from '@dbstudio/core-ipc-codec';
import { buildWhere } from '@dbstudio/core-filter';
import { GridDataSource } from '../grid/useGridData';
import { referencingRowOptions } from './referencingRowsModel';

const relation = { database: 'child_db', table: 'items', constraintName: 'fk_child_parent', columns: ['first', 'second'], referencedColumns: ['a', 'b'] };

it('按外键对应顺序绑定复合原值，保留空字符串及字面量 NULL，忽略编辑草稿', () => {
  const source = new GridDataSource(encodeColumnar([['', 'NULL']], ['b', 'a']));
  source.setDirty(0, 1, '待提交');
  const [option] = referencingRowOptions([relation], source, 0);
  expect(option.relation.database).toBe('child_db');
  expect(option.unavailableReason).toBeUndefined();
  expect(buildWhere(option.filter!)).toEqual({ sql: '(`first` = ? AND `second` = ?)', params: ['NULL', ''], preview: "WHERE (`first` = 'NULL' AND `second` = '')" });
  expect(option.filter?.groups[0].conditions.map((condition) => condition.id)).toEqual(['reference-0', 'reference-1']);
});

it('NULL、缺列和未保存行均禁用完整关系；不会生成部分条件', () => {
  const source = new GridDataSource(encodeColumnar([[null, 'a']], ['b', 'a']));
  source.setExtraRows(1);
  expect(referencingRowOptions([relation], source, 0)[0]).toMatchObject({ filter: null, unavailableReason: expect.stringContaining('NULL') });
  expect(referencingRowOptions([relation], source, 1)[0].filter).toBeNull();
  const missing = { ...relation, referencedColumns: ['a', 'missing'] };
  expect(referencingRowOptions([missing], source, 0)[0]).toMatchObject({ filter: null, unavailableReason: expect.stringContaining('missing') });
});

it('二进制键由 UNHEX 参数绑定，超出安全整数范围的键仍保留精确字符串', () => {
  const source = new GridDataSource(encodeColumnar([[new Uint8Array([0, 255, 56]), '9007199254740993']], ['a', 'b']));
  const [option] = referencingRowOptions([relation], source, 0);
  expect(buildWhere(option.filter!)).toMatchObject({ sql: '(`first` = UNHEX(?) AND `second` = ?)', params: ['00ff38', '9007199254740993'] });
});
