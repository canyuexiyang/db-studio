import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectSkip } from './verify-status.mjs';

test('识别脚本报告的跳过项，忽略正常断言中的提示文字', () => {
  for (const line of ['跳过：缺少环境', '  ⏭️ 事件·模板 — 未开启', '⚠️ 跳过：缺少环境', '对象生命周期：12/12 通过，1 跳过，耗时 23ms', '通过 3/3，跳过 1']) {
    assert.equal(detectSkip(line), true, line);
  }
  for (const line of ['通过 8/8，跳过 0', '通过，0 跳过，耗时 1ms', '✅ 1 条未填完已跳过', '✅ 生产环境第三层']) {
    assert.equal(detectSkip(line), false, line);
  }
});
