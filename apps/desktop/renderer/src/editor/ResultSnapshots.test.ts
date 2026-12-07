import { describe, expect, it } from 'vitest';
import { encodeColumnar } from '@dbstudio/core-ipc-codec';
import { compareResultSnapshot } from './ResultSnapshots';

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
});
