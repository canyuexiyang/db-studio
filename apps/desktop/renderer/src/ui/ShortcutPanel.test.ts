import { describe, expect, it } from 'vitest';
import { shortcutGroups } from './ShortcutPanel';

describe('快捷键面板', () => {
  it('在 Redis 与 MongoDB 范围搜索 ⌘R，分别包含该视图的执行别名和对应条件', () => {
    expect(shortcutGroups('⌘R', 'redis').flatMap(({ rows }) => rows)).toContainEqual(expect.objectContaining({
      label: '执行 Redis 只读命令', keys: '⌘⏎', aliasKeys: ['⌘R'], when: '焦点在 Redis 只读命令区域',
    }));
    const mongo = shortcutGroups('⌘R', 'mongo').flatMap(({ rows }) => rows);
    expect(mongo).toContainEqual(expect.objectContaining({ label: '执行 MongoDB 查询', keys: '⌘⏎', aliasKeys: ['⌘R'], when: 'MongoDB 文档标签' }));
    expect(mongo.some(({ scope }) => scope === 'redis')).toBe(false);
  });

  it('从文档标签也能按全局命令面板的别名搜索，⌘T 说明文档标签限制', () => {
    expect(shortcutGroups('⇧⌘P', 'mongo').flatMap(({ rows }) => rows)).toEqual([
      expect.objectContaining({ label: '命令面板…', keys: '⌘K', aliasKeys: ['⇧⌘P'] }),
    ]);
    expect(shortcutGroups('新建查询标签', 'redis').flatMap(({ rows }) => rows)).toEqual([
      expect.objectContaining({ keys: '⌘T', when: '当前不是 Redis 键浏览器或 MongoDB 文档浏览器' }),
    ]);
  });
});
