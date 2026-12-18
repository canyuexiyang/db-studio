/** 窗口内主动连接共用握手；主进程发起的自动重连则等状态推送。超时由驱动控制。 */
export class ConnectionAttempts {
  private readonly active = new Map<string, Promise<boolean>>();
  private readonly automatic = new Map<string, (ok: boolean) => void>();

  join(id: string, connect: () => Promise<boolean>): Promise<boolean> {
    const pending = this.active.get(id);
    if (pending) return pending;
    const next = connect().finally(() => this.active.delete(id));
    this.active.set(id, next);
    return next;
  }

  wait(id: string): Promise<boolean> {
    return this.join(id, () => new Promise(resolve => this.automatic.set(id, resolve)));
  }

  update(id: string, state: string): void {
    if (state === 'connecting') return;
    this.automatic.get(id)?.(state === 'connected' || state === 'busy');
    this.automatic.delete(id);
  }
}
