import type { FilterModel } from '@dbstudio/core-filter';
import type { TableMeta } from '@dbstudio/core-schema-cache';
import { describe, expect, it, vi } from 'vitest';
import { cellFilterNotice } from '../grid/filterBarModel';
import { resolveGridState } from '../grid/gridStates';
import { RequestGate } from './requestGate';
import {
  failedFilterDraft, notifyAppliedFilter, reloadViewOptions, tableLoadErrorToast, tableLoadFailure, tableReloadStarted,
  toastAfterSuccessfulLoad, hiddenViewError, hiddenGridColumn, canReloadView,
} from './tableReload';

const original: FilterModel = { groups: [{ id: 'g', logic: 'AND', conditions: [
  { id: 'id', column: 'id', operator: 'gte', value: '2' },
] }] };
const next: FilterModel = { groups: [{ id: 'g', logic: 'AND', conditions: [
  { id: 'date', column: 'created_at', operator: 'eq', value: '2025-02-29' },
] }] };
const sorts = [{ column: 'id', direction: 'DESC' as const }];

describe('隐藏列视图的恢复', () => {
  it('冷开视图记忆未生效时，重开、空模型刷新、旧条件重试均不能绕过显式清空', () => {
    const error = { kind: 'hidden-column' as const, message: '未查询' };
    const tab = { filter: null, sorts: [] };
    for (const options of [{}, reloadViewOptions(tab), reloadViewOptions({ filter: original, sorts })]) {
      expect(canReloadView(error, options)).toBe(false);
    }
    expect(canReloadView(error, { clearHiddenView: true })).toBe(true);
    expect(canReloadView(tableReloadStarted(error).loadError, reloadViewOptions(tab))).toBe(false);
    expect(tab).toStrictEqual({ filter: null, sorts: [] });
  });

  it.each([null, '读取失败', { kind: 'filter-change' as const, message: '条件无效' }])(
    '普通表或其他加载错误可照常重试，过期的清空操作不再生效 %j', error => {
      expect(canReloadView(error, reloadViewOptions({ filter: original, sorts }))).toBe(true);
      expect(canReloadView(error, { clearHiddenView: true })).toBe(false);
    });
});

describe('表格重载成功后的错误提示', () => {
  it.each([
    { filterChange: true, text: '筛选变更未应用：无效日期' },
    { filterChange: false, text: '打开表失败：无效日期' },
  ])('仅清除本表较早的 $text，来源只含标签与请求序号', ({ filterChange, text }) => {
    const gate = new RequestGate();
    const error = tableLoadErrorToast('a', gate.begin('a'), '无效日期', filterChange);
    expect(error).toStrictEqual({ text, tone: 'error', tableLoad: { tabId: 'a', seq: 1 } });
    expect(toastAfterSuccessfulLoad(error, 'a', gate.begin('a'))).toBeNull();
  });

  it('同文跨标签、非查表错误、另一条正常提示以及手动关闭均保持原状态', () => {
    const other = tableLoadErrorToast('b', 1, '无效日期', true);
    const unrelated = { text: other.text, tone: other.tone };
    const info = cellFilterNotice('name', 'eq', '常规值');
    for (const current of [other, unrelated, info, null]) {
      expect(toastAfterSuccessfulLoad(current, 'a', 3)).toBe(current);
    }
  });

  it('更晚的失败覆盖旧错误，即使文案相同也不能被旧成功回调关闭', () => {
    const gate = new RequestGate();
    const stale = gate.begin('a');
    const later = gate.begin('a');
    const current = tableLoadErrorToast('a', later, '无效日期', true);
    expect(toastAfterSuccessfulLoad(current, 'a', stale)).toBe(current);
    expect(toastAfterSuccessfulLoad(current, 'a', later)).toBe(current);
    expect(toastAfterSuccessfulLoad(current, 'a', gate.begin('a'))).toBeNull();
  });
});

describe('修正本次查询失败的条件', () => {
  const table: TableMeta = {
    name: 'orders', kind: 'table', comment: null, estimatedRows: null, engine: null, collation: null,
    columns: ['id', 'created_at', 'name'].map(name => ({
      name, dataType: 'varchar(64)', nullable: true, defaultValue: null, comment: null,
      isPrimaryKey: false, isUnique: false, autoIncrement: false, charset: null, collation: null,
    })),
  };
  const tab = { table, sorts, filter: original, database: 'shop' };
  const options = reloadViewOptions(tab, next);

  it('视图记忆或外键导航引用隐藏列时明确要求重选，不把旧条件降级为全表查询', () => {
    const hidden = { ...table, columns: table.columns.map(c => c.name === 'id' ? { ...c, mysqlInvisible: true as const } : c) };
    expect(hiddenGridColumn(hidden, 'ID')).toBe(true);
    expect(hiddenGridColumn(hidden, 'name')).toBe(false);
    expect(hiddenGridColumn(undefined, 'id')).toBe(false);
    expect(hiddenViewError(table, original, sorts)).toBeNull();
    for (const reason of [hiddenViewError(hidden, original, []), hiddenViewError(hidden, next, sorts)]) {
      expect(reason?.kind).toBe('hidden-column');
      const state = resolveGridState({ disconnected: false, loading: false, hasPayload: true, rowCount: 5, error: reason });
      expect(state.hint).toContain('隐藏列');
      expect(state.retryLabel).toContain('清空筛选和排序');
    }
    const disabled = structuredClone(original);
    disabled.groups[0].conditions[0].enabled = false;
    expect(hiddenViewError(hidden, disabled, [])).toBeNull();
    expect(hiddenViewError(hidden, next, [])).toBeNull();
    expect(hiddenViewError(hidden, null, [])).toBeNull();
    expect(original.groups[0].conditions[0].column).toBe('id');
    expect(tab.sorts).toEqual(sorts);
  });

  it('失败只保留草稿，重新打开与取消不改变生效模型，下一次失败换成新草稿', () => {
    const first = { ...tab, ...tableLoadFailure(options, '无效日期', table) };
    expect(first.loadError).toMatchObject({ kind: 'filter-change', message: '无效日期', draft: next });
    expect(failedFilterDraft(first, true)).toBe(next);
    const edited: FilterModel = { groups: [{ id: 'g', logic: 'AND', conditions: [
      { id: 'rx', column: 'name', operator: 'regexp', value: '[' },
    ] }] };
    expect(failedFilterDraft(first, true)).toEqual(next);
    const second = { ...first, ...tableLoadFailure(reloadViewOptions(first, edited), '正则错误', table) };
    expect(second.loadError).not.toBe(first.loadError);
    expect(failedFilterDraft(second, true)).toBe(edited);
    expect(reloadViewOptions(second).filter).toBe(original);
    const retry = { ...second, ...tableReloadStarted(second.loadError) };
    expect(retry.loadError).toStrictEqual({ kind: 'filter-change', message: '正则错误' });
    expect(failedFilterDraft({ ...retry, loading: false }, true)).toBeUndefined();
  });

  it('首个筛选也可修正，后台、加载、切库和列定义失效时不提供入口', () => {
    const failed = { ...tab, filter: null, ...tableLoadFailure(options, '无效日期', table) };
    expect(failedFilterDraft(failed, true)).toBe(next);
    expect(failedFilterDraft(failed, false)).toBeUndefined();
    expect(failedFilterDraft({ ...failed, loading: true }, true)).toBeUndefined();
    expect(failedFilterDraft({ ...failed, staleSchema: true }, true)).toBeUndefined();
    const pg = { ...failed, pg: { engine: 'postgresql' as const, version: 1 as const, schema: 'public', target: 'demo' } };
    expect(failedFilterDraft(pg, true, 'shop')).toBe(next);
    expect(failedFilterDraft(pg, true, 'other')).toBeUndefined();
    expect(failedFilterDraft(pg, true)).toBeUndefined();
  });

  it('连接与元数据错误、普通重查、清空、停用、未填完或缺失列均无可恢复草稿', () => {
    expect(tableLoadFailure(options, '连接失败').loadError).not.toHaveProperty('draft');
    expect(tableLoadFailure(reloadViewOptions(tab), '重试失败', table).loadError).toBe('重试失败');
    const candidate = next.groups[0].conditions[0];
    for (const conditions of [[], [{ ...candidate, enabled: false }], [{ ...candidate, value: undefined }],
      [candidate, { ...candidate, column: 'dropped' }]]) {
      const model = { groups: [{ ...next.groups[0], conditions }] };
      expect(tableLoadFailure(reloadViewOptions(tab, model), '失败', table).loadError)
        .toStrictEqual({ kind: 'filter-change', message: '失败' });
    }
  });
});

describe('主动筛选的成功提示', () => {
  const visible = () => ({ filter: next, loading: false, loadError: null });
  const cell = cellFilterNotice('note', 'eq', '错误字样也可以是正常文本');

  it('先保存再重载也要等到首个成功结果，零行有效，保留快筛指定的语气', async () => {
    let finish!: (rows: number) => void;
    const request = new Promise<number>(resolve => { finish = resolve; });
    const toast = vi.fn();
    const done = notifyAppliedFilter(request, next, cell, visible, toast);
    await Promise.resolve();
    expect(toast).not.toHaveBeenCalled();
    finish(0);
    await done;
    expect(toast.mock.calls).toEqual([[cell.text, 'ok']]);
  });

  it.each(['已清空全部筛选条件', '已删除条件：id', 'id 等于'])('%s 仅在生效后按原文提示', async note => {
    const toast = vi.fn();
    const draft = note.includes('清空') ? { groups: [] } : next;
    await notifyAppliedFilter(Promise.resolve(3), draft, note, () => ({ ...visible(), filter: draft }), toast);
    expect(toast.mock.calls).toEqual([[note]]);
  });

  it('取消、失败及被丢弃的请求返回 null，不覆盖已有反馈', async () => {
    const toast = vi.fn();
    for (const note of [cell, '已删除条件：id', '已清空全部筛选条件']) {
      await notifyAppliedFilter(Promise.resolve(null), next, note, visible, toast);
    }
    expect(toast).not.toHaveBeenCalled();
  });

  it('以响应时可见的表为准，切走、关闭、被新条件替代或已重新加载均不误报', async () => {
    const toast = vi.fn();
    for (const changed of [null, { ...visible(), filter: original }, { ...visible(), loading: true },
      { ...visible(), loadError: '刷新失败' }]) {
      let current: ReturnType<typeof visible> | typeof changed = visible();
      const done = notifyAppliedFilter(Promise.resolve(1), next, cell, () => current, toast);
      current = changed;
      await done;
    }
    expect(toast).not.toHaveBeenCalled();
  });
});

describe('表数据重载', () => {
  it.each([
    { label: '初次筛选', filter: null, draft: next },
    { label: '替换已有条件', filter: original, draft: next },
    { label: '清空', filter: original, draft: { groups: [] } },
  ])('$label 失败只更新本次错误，恢复按原模型和排序重载', ({ filter, draft }) => {
    const tab = { filter, sorts };
    const options = reloadViewOptions(tab, draft);
    expect(options.filter).toBe(draft);
    // 先保存再重载也只需传递这份 options，不依赖当前激活的标签或已关闭的弹窗。
    const failure = tableLoadFailure(options, '校验不通过');
    expect(failure).toStrictEqual({ loading: false, loadError: { kind: 'filter-change', message: '校验不通过' } });
    const restored = reloadViewOptions({ ...tab, ...failure });
    expect(restored.filter).toBe(filter);
    expect(restored.keepSort).toBe(true);
    expect(restored.sorts).toBe(sorts);
    expect(tableLoadFailure(restored, '刷新失败')).toStrictEqual({ loading: false, loadError: '刷新失败' });
  });

  it('分页、重排、回查携带已有筛选不当作主动变更', () => {
    for (const options of [{ filter: original, limit: 6000 }, { filter: original, sorts }, { filter: next }]) {
      expect(tableLoadFailure(options, '网络错误').loadError).toBe('网络错误');
    }
  });
});
