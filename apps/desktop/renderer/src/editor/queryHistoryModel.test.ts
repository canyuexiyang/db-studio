import { describe, expect, it } from 'vitest';
import { splitStatements } from '@dbstudio/core-sql-editor';
import { historyEntryDetails } from './queryHistoryModel';
import { historyAppendText } from './SqlEditorCore';

describe('查询历史复用', () => {
  it.each([
    ['SELECT 1', ';\n\nSELECT 2'],
    ['SELECT 1; ', '\n\nSELECT 2'],
    ['SELECT 1 -- 还在编辑', '\n;\n\nSELECT 2'],
    ['SELECT 1 --\t行尾注释', '\n;\n\nSELECT 2'],
    ['SELECT 1 --\x7f行尾注释', '\n;\n\nSELECT 2'],
    ['SELECT 1 --\x01行尾注释', '\n;\n\nSELECT 2'],
    ['SELECT 1; -- 已完成', '\n\nSELECT 2'],
  ])('保留原文，把历史 SQL 追加为另一条语句：%s', (draft, suffix) => {
    const append = historyAppendText(draft, 'SELECT 2');
    expect(append).toBe(suffix);
    expect(splitStatements(draft + append)).toHaveLength(2);
  });

  it('空文档无需分隔，未闭合的引号或注释保留原样', () => {
    expect(historyAppendText('  ', 'SELECT 2')).toBe('SELECT 2');
    expect(historyAppendText("SELECT '未写完", 'SELECT 2')).toBeNull();
    expect(historyAppendText('SELECT 1; /* 未写完', 'SELECT 2')).toBeNull();
  });

  it('展示历史记录的原连接、库、耗时和真实状态', () => {
    const row = {
      id: 1, sql: 'SELECT 1', success: false, error: '已取消',
      connectionId: 'c1', database: null, durationMs: 31,
    };
    expect(historyEntryDetails(row, [{ id: 'c1', name: '开发环境' }]))
      .toBe('开发环境 · 未指定库 · 已取消 · 31 ms');
    expect(historyEntryDetails({ ...row, error: '超时', database: 'work' }, []))
      .toBe('c1 · work · 失败 · 31 ms');
  });
});
