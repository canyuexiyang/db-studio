import { expect, it, vi } from 'vitest';
import { columnarByteLength, encodeColumnar } from '@dbstudio/core-ipc-codec';
import { ResultMemory } from './resultMemory';

const sample = () => encodeColumnar([['北京'], ['上海']], ['city']);
it('先释放最久未用的后台数据，活跃、固定、脏数据和快照共用保护语义', async () => {
  const a = sample(), b = sample(), c = sample();
  const bytes = columnarByteLength(a);
  const budget = new ResultMemory(bytes * 2);
  const releaseA = vi.fn(), releaseB = vi.fn(), releaseC = vi.fn();
  budget.report('tables', [
    { payload: a, protected: false, release: releaseA },
    { payload: b, protected: false, release: releaseB },
  ]);
  budget.report('snapshot', [{ payload: a, protected: true, release: releaseA }]);
  await Promise.resolve();
  expect(budget.bytes()).toBe(bytes * 2);
  budget.report('editor', [{ payload: c, protected: true, release: releaseC }]);
  await Promise.resolve();
  expect(releaseA).not.toHaveBeenCalled();
  expect(releaseB).toHaveBeenCalledOnce();
  expect(releaseC).not.toHaveBeenCalled();
  expect(budget.bytes()).toBe(bytes * 2);
});

it('只有保护项时允许超过软上限，关闭后移除占用', async () => {
  const budget = new ResultMemory(1);
  const entry = { payload: sample(), protected: true, release: vi.fn() };
  budget.report('a', [entry]);
  await Promise.resolve();
  expect(budget.bytes()).toBeGreaterThan(1);
  expect(entry.release).not.toHaveBeenCalled();
  budget.report('a', []);
  await Promise.resolve();
  expect(budget.bytes()).toBe(0);
});
