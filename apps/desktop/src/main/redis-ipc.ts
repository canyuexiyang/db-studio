import type { IpcMainInvokeEvent } from 'electron';
import {
  IPC, type IpcResult, type RedisCancelRequest, type RedisConfirmMutationRequest, type RedisDiscardMutationRequest,
  type RedisOperationRequest, type RedisPrepareMutationRequest, type RedisReadRequest, type RedisRunCommandRequest,
  type RedisScanRequest,
} from '../shared/ipc-channels.js';
import type { HandlerDeps } from './ipc-handlers.js';
import { RedisWorkspaceError } from './redis-errors.js';
import { validHandle } from './redis-workspace.js';

type Wrap = <T>(action: () => Promise<T> | T) => Promise<IpcResult<T>>;

export function registerRedisIpcHandlers({ ipcMain, connections, sessions }: HandlerDeps, wrap: Wrap): void {
  const listeners = new WeakSet<object>();
  function authorize(event: IpcMainInvokeEvent, req: { connId: string }): number {
    const sender = event?.sender;
    if (!sender || !Number.isSafeInteger(sender.id) || sender.isDestroyed() ||
        (sender.mainFrame && event.senderFrame !== sender.mainFrame)) {
      throw new RedisWorkspaceError('VALIDATION', '无法确认发起 Redis 操作的窗口');
    }
    if (!req || typeof req.connId !== 'string' || !req.connId) {
      throw new RedisWorkspaceError('VALIDATION', 'Redis 连接 ID 无效');
    }
    const config = connections.get(req.connId);
    if (!config) throw new RedisWorkspaceError('NOT_FOUND', '连接不存在');
    if (config.type !== 'redis') throw new RedisWorkspaceError('NOT_IMPLEMENTED', '此操作仅适用于 Redis 连接');
    if (!listeners.has(sender)) {
      listeners.add(sender);
      const id = sender.id;
      sender.once('destroyed', () => sessions.redis.releaseOwner(id));
    }
    return sender.id;
  }

  ipcMain.handle(IPC.REDIS_SELECT_DB, (event, req: RedisOperationRequest) =>
    wrap(() => sessions.redis.selectDb(req, authorize(event, req))));
  ipcMain.handle(IPC.REDIS_SCAN, (event, req: RedisScanRequest) =>
    wrap(() => sessions.redis.scan(req, authorize(event, req))));
  ipcMain.handle(IPC.REDIS_READ, (event, req: RedisReadRequest) =>
    wrap(() => sessions.redis.read(req, authorize(event, req))));
  ipcMain.handle(IPC.REDIS_RUN_COMMAND, (event, req: RedisRunCommandRequest) =>
    wrap(() => sessions.redis.command(req, authorize(event, req))));
  ipcMain.handle(IPC.REDIS_PREPARE_MUTATION, (event, req: RedisPrepareMutationRequest) =>
    wrap(() => sessions.redis.prepare(req, authorize(event, req))));
  ipcMain.handle(IPC.REDIS_CONFIRM_MUTATION, (event, req: RedisConfirmMutationRequest) =>
    wrap(() => sessions.redis.confirm(req, authorize(event, req))));
  ipcMain.handle(IPC.REDIS_DISCARD_MUTATION, (event, req: RedisDiscardMutationRequest) => wrap(() => {
    const owner = authorize(event, req);
    if (!validHandle(req.planId)) throw new RedisWorkspaceError('VALIDATION', 'Redis 预演句柄无效');
    return sessions.redis.discard(req.connId, req.planId, owner);
  }));
  ipcMain.handle(IPC.REDIS_CANCEL, (event, req: RedisCancelRequest) => wrap(() => {
    const owner = authorize(event, req);
    if (!validHandle(req.operationId)) throw new RedisWorkspaceError('VALIDATION', 'Redis 操作句柄无效');
    return sessions.redis.cancel(req.connId, req.operationId, owner);
  }));
}
