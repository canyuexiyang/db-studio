import { describe, expect, it } from 'vitest';
import { encodeColumnar } from '@dbstudio/core-ipc-codec';
import { compareResultSnapshot, compareResultSnapshotByKey } from './ResultSnapshots';

describe('结果快照比较', () => {
  it('按位置比较，区分 NULL 和空串，按字节识别二进制相等', () => {
    const first = encodeColumnar([[null, Uint8Array.of(1, 2)]], ['备注', '附件']);
    const second = encodeColumnar([['', Uint8Array.of(1, 2)], ['新增', null]], ['备注', '附件']);
    expect(compareResultSnapshot(first, second)).toMatchObject({
      rowsCompared: 1,
      changedCells: 1,
      rowDifference: 1,
      changes: [{ row: 1, column: '备注' }],
    });
  });

  it('列名或列顺序变化时拒绝按位置比较', () => {
    const first = encodeColumnar([[1, 2]], ['主键', '数值']);
    const reordered = encodeColumnar([[2, 1]], ['数值', '主键']);
    expect(compareResultSnapshot(first, reordered)).toBeNull();
  });

  it('同名结果列保留精确下标供定位使用', () => {
    const before = encodeColumnar([['a', 'old']], ['内容', '内容']);
    const after = encodeColumnar([['a', 'new']], ['内容', '内容']);
    expect(compareResultSnapshot(before, after)?.changes).toMatchObject([{ row: 1, column: '内容', columnIndex: 1 }]);
  });

  it('用完整复合键匹配重排的行，保真并区分两侧独有的键', () => {
    const columns = ['租户', '主键', '值'];
    const first = encodeColumnar([['a', '9007199254740993', null], ['b', '9007199254740993', 'b'], ['c', '2', 'c']], columns);
    const second = encodeColumnar([['b', '9007199254740993', 'b'], ['a', '9007199254740993', ''], ['d', '2', 'd']], columns);
    expect(compareResultSnapshotByKey(first, second, [0, 1])).toMatchObject({
      kind: 'ok', rowsCompared: 2, changedCells: 1, onlyBefore: 1, onlyAfter: 1,
      changes: [{ row: 2, column: '值' }],
    });
  });

  it('拒绝 NULL、重复、未明确指定的键和未能完整比对的结果', () => {
    const one = encodeColumnar([['1']], ['id']);
    const missing = encodeColumnar([[null]], ['id']);
    const repeated = encodeColumnar([['1'], ['1']], ['id']);
    const huge = encodeColumnar(Array.from({ length: 20_001 }, (_, i) => [i]), ['id']);
    expect(compareResultSnapshotByKey(one, missing, [0])).toMatchObject({ kind: 'null-key' });
    expect(compareResultSnapshotByKey(repeated, one, [0])).toMatchObject({ kind: 'duplicate-key' });
    expect(compareResultSnapshotByKey(one, one, [])).toMatchObject({ kind: 'invalid-key' });
    expect(compareResultSnapshotByKey(one, huge, [0])).toMatchObject({ kind: 'budget' });
  });
});
