import { describe, expect, it } from 'vitest';
import { DataNavigation } from './dataNavigation';

const view = (id: string, value?: string) => ({
  id, sorts: [], filter: value === undefined ? null : { groups: [
    { id: 'g', logic: 'AND' as const, conditions: [{ id: 'c', column: 'name', operator: 'eq' as const, value }] },
  ] },
});

describe('数据浏览历史', () => {
  it('刷新不新增记录，回退后新访问丢弃前进分支', () => {
    const history = new DataNavigation();
    history.record(view('A'));
    history.record(view('A'));
    expect(history.target(-1)).toBeUndefined();
    history.record(view('B'));
    history.record(view('B', 'new'));
    expect(history.restore(history.target(-1)!)).toBe(true);
    expect(history.target(1)?.filter).toEqual(view('B', 'new').filter);
    history.record(view('C'));
    expect(history.target(1)).toBeUndefined();
    history.keepOnly(new Set(['A', 'C']));
    expect(history.target(-1)?.id).toBe('A');
    expect(history.filters('B')).toEqual([]);
  });

  it('只保留 60 个位置与每个表标签最近 10 组不重复有效条件', () => {
    const history = new DataNavigation();
    for (let i = 0; i < 70; i++) history.record(view('A', String(i)));
    history.record(view('A', '68'));
    history.record(view('A'));
    expect(history.filters('A')).toHaveLength(10);
    expect(history.filters('A')[0].model).toEqual(view('A', '68').filter);
    expect(history.filters('B')).toEqual([]);
    let total = 1;
    while (history.target(-1)) {
      history.restore(history.target(-1)!);
      total++;
    }
    expect(total).toBe(60);
  });
});
