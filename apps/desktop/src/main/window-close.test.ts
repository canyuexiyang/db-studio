import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IPC } from '../shared/ipc-channels.js';
import { BEFORE_CLOSE_TIMEOUT_MS, installCloseGuard, registerCloseGuardIpc } from './window.js';

const electron = vi.hoisted(() => ({
  BrowserWindow: { fromWebContents: vi.fn() },
  dialog: { showMessageBox: vi.fn(async () => ({ response: 0 })) },
}));
vi.mock('electron', () => electron);

function createGuard() {
  const sender = Object.assign(new EventEmitter(), { send: vi.fn() });
  const window = Object.assign(new EventEmitter(), { webContents: sender, isDestroyed: () => false, close: vi.fn() });
  electron.BrowserWindow.fromWebContents.mockReturnValue(window);
  const handlers = new Map<string, (event: unknown, message: unknown) => unknown>();
  registerCloseGuardIpc({ handle: (channel: string, cb: never) => handlers.set(channel, cb) } as never);
  installCloseGuard(window as never);
  const closeEvent = { preventDefault: vi.fn() };
  window.emit('close', closeEvent);
  const requestId = sender.send.mock.calls[0][1].requestId;
  const reply = (value: boolean | 'pending', id = requestId) =>
    handlers.get(IPC.APP_BEFORE_CLOSE_REPLY)!({ sender }, { ok: value, requestId: id });
  return { window, closeEvent, requestId, reply };
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('原生窗口关闭守卫', () => {
  it('确认中超过旧超时仍保留窗口，并忽略过期请求的答复', async () => {
    vi.useFakeTimers();
    const guard = createGuard();
    expect(guard.closeEvent.preventDefault).toHaveBeenCalled();
    guard.reply('pending');
    await vi.advanceTimersByTimeAsync(BEFORE_CLOSE_TIMEOUT_MS + 1);
    guard.reply(true, guard.requestId - 1);
    expect(electron.dialog.showMessageBox).not.toHaveBeenCalled();
    expect(guard.window.close).not.toHaveBeenCalled();
    guard.reply(true);
    expect(guard.window.close).toHaveBeenCalledOnce();
  });

  it('无回执只弹原生确认，用户选择等待则保留窗口', async () => {
    vi.useFakeTimers();
    const guard = createGuard();
    await vi.advanceTimersByTimeAsync(BEFORE_CLOSE_TIMEOUT_MS + 1);
    expect(electron.dialog.showMessageBox).toHaveBeenCalledOnce();
    expect(guard.window.close).not.toHaveBeenCalled();
  });
});
