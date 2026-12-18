import { expect, it, vi } from 'vitest';
import { ConnectionAttempts } from './connectionAttempts';

it.each([true, false])('并发开表共享 22 秒握手实际结果 %s，失败或取消后可以重试', async result => {
  vi.useFakeTimers();
  try {
    const attempts = new ConnectionAttempts();
    const connect = vi.fn(() => new Promise<boolean>(resolve => setTimeout(() => resolve(result), 22000)));
    const first = attempts.join('a', connect);
    const second = attempts.join('a', connect);
    const done = vi.fn();
    void second.then(done);
    await vi.advanceTimersByTimeAsync(16000);
    expect(done).not.toHaveBeenCalled();
    expect(connect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(6000);
    expect(await Promise.all([first, second])).toEqual([result, result]);
    expect(await attempts.join('a', async () => true)).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it('自动重连等待对应连接的终态，不串到其它连接，断开时终止', async () => {
  const attempts = new ConnectionAttempts();
  const first = attempts.wait('a');
  const second = attempts.wait('b');
  attempts.update('a', 'connecting');
  attempts.update('b', 'closed');
  attempts.update('a', 'connected');
  expect(await Promise.all([first, second])).toEqual([true, false]);
});
