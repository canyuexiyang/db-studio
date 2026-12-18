import type { IpcMainInvokeEvent } from 'electron';
import type { ConnectionConfig, DriverHandshake } from '@dbstudio/core-connection';
import type { ColumnarPayload } from '@dbstudio/core-ipc-codec';
import { PgDriverError } from '@dbstudio/core-driver-postgresql/metadata';
import { connectionCredentialsChanged } from '../shared/connection-target.js';
import {
  IPC, EVENT_QUERY_PROGRESS, type ConnectResult, type ConnectionCredentials, type IpcResult,
  type PgCatalogResult, type PgConfirmMutationResult, type PgOpenTableRequest, type PgOpenTableResult,
  type PgForeignKeysResult, type PgObjectInfoRequest, type PgObjectInfoResult, type PgTableTarget,
  type PgPrepareMutationRequest, type PgPrepareMutationResult, type PgRunQueryRequest, type QueryOutcomeDto,
} from '../shared/ipc-channels.js';
import { describePgError } from './pg-workspace.js';
import type { HandlerDeps } from './ipc-handlers.js';
import { PgSnapshots } from './pg-snapshot.js';

interface PgIpcSessions {
  pgCatalog(config: ConnectionConfig, refresh: boolean): Promise<PgCatalogResult>;
  pgSwitchDatabase(config: ConnectionConfig, database: string, password: string | null, credentials: ConnectionCredentials,
    beforeRelease: () => void): Promise<DriverHandshake>;
  pgOpenTable(req: PgOpenTableRequest, ownerId: number): Promise<PgOpenTableResult>;
  pgObjectInfo(req: PgObjectInfoRequest): Promise<PgObjectInfoResult>;
  pgForeignKeys(connId: string, target: PgTableTarget): Promise<PgForeignKeysResult>;
  pgRunQuery(req: PgRunQueryRequest, ownerId: number, onProgress?: (payload: ColumnarPayload, queryId: string) => void): Promise<QueryOutcomeDto>;
  pgPrepareMutation(req: PgPrepareMutationRequest, ownerId: number): Promise<PgPrepareMutationResult>;
  pgConfirmMutation(planId: string, ownerId: number, queryId?: string): Promise<PgConfirmMutationResult>;
  pgDiscardMutation(planId: string, ownerId: number): boolean;
  pgReleaseOwner(ownerId: number): void;
}

type PgIpcDeps = Pick<HandlerDeps, 'ipcMain' | 'connections' | 'transfers' | 'windows'> & {
  sessions: PgIpcSessions & Pick<HandlerDeps['sessions'], 'stateOf'>;
};

type Wrap = <T>(action: () => Promise<T> | T) => Promise<IpcResult<T>>;

export function registerPgIpcHandlers(deps: PgIpcDeps, wrap: Wrap): PgSnapshots {
  const { ipcMain, connections, sessions, transfers, windows } = deps;
  const snapshots = new PgSnapshots();
  const owners = new WeakSet<object>();
  function owner(event: IpcMainInvokeEvent): number {
    const sender = event?.sender;
    if (!sender || !Number.isSafeInteger(sender.id) || sender.isDestroyed()) {
      throw new PgDriverError('VALIDATION', '无法确认发起 PostgreSQL 操作的窗口');
    }
    if (!owners.has(sender)) {
      owners.add(sender);
      const id = sender.id;
      sender.once('destroyed', () => { sessions.pgReleaseOwner(id); });
    }
    return sender.id;
  }

  function config(connId: string): ConnectionConfig {
    const found = connections.get(connId);
    if (!found) throw new PgDriverError('NOT_FOUND', '连接不存在');
    if (found.type !== 'postgresql') throw new PgDriverError('NOT_IMPLEMENTED', '该操作只适用于 PostgreSQL 连接');
    return found;
  }

  const run = <T>(action: () => Promise<T> | T) => wrap(async () => {
    try {
      return await action();
    } catch (error) {
      throw describePgError(error);
    }
  });

  ipcMain.handle(IPC.PG_CATALOG, (_event, req: { connId: string; options?: { refresh?: boolean } }) =>
    run(() => sessions.pgCatalog(config(req.connId), req.options?.refresh === true)));

  ipcMain.handle(IPC.PG_SWITCH_DATABASE, (_event, req: { connId: string; database: string; credentials?: ConnectionCredentials }) =>
    run<ConnectResult>(async () => {
      const cfg = config(req.connId);
      const assertAvailable = () => {
        if (windows.count() > 1 || transfers.hasConnectionTask(req.connId)) {
          throw new PgDriverError('BUSY', '请先关闭其他窗口或等待当前连接的传输任务结束');
        }
      };
      assertAvailable();
      if (typeof req.database !== 'string' || !req.database || req.database.includes('\0') ||
          Buffer.byteLength(req.database, 'utf8') > 63) {
        throw new PgDriverError('VALIDATION', 'PostgreSQL 库名无效');
      }
      const password = req.credentials?.password ?? (cfg.promptEveryTime ? null : await connections.passwordFor(cfg.id));
      if (!password) {
        throw new PgDriverError('VALIDATION', '请输入目标 PostgreSQL 库的数据库密码');
      }
      const ssh = await connections.sshCredentialsFor(cfg, req.credentials);
      if (cfg.ssh.enabled && cfg.ssh.authType === 'password' && !ssh.password) {
        throw new PgDriverError('VALIDATION', '请输入 SSH 密码');
      }
      const recheck = () => {
        const current = config(req.connId);
        if (connectionCredentialsChanged(cfg, current)) throw new PgDriverError('SOURCE_CHANGED', 'PostgreSQL 连接配置已变更，请重试');
        assertAvailable();
        return current;
      };
      const result = await sessions.pgSwitchDatabase(recheck(), req.database, password, {
        sshPassword: ssh.password, passphrase: ssh.passphrase,
      }, recheck);
      return { ...result, state: sessions.stateOf(req.connId) };
    }));

  ipcMain.handle(IPC.PG_OPEN_TABLE, (event, req: PgOpenTableRequest) =>
    run(async () => {
      const ownerId = owner(event);
      const cfg = config(req.connId);
      const outcome = await sessions.pgOpenTable(req, ownerId);
      if (req.probe !== undefined) return outcome;
      return { ...outcome, snapshotQueryId: snapshots.remember(event.sender, cfg, outcome, req.target) };
    }));

  ipcMain.handle(IPC.PG_OBJECT_INFO, (_event, req: PgObjectInfoRequest) =>
    run(() => {
      config(req.connId);
      return sessions.pgObjectInfo(req);
    }));

  ipcMain.handle(IPC.PG_FOREIGN_KEYS, (_event, req: { connId: string; target: PgTableTarget }) =>
    run(() => {
      config(req.connId);
      return sessions.pgForeignKeys(req.connId, req.target);
    }));

  ipcMain.handle(IPC.PG_RUN_QUERY, (event, req: PgRunQueryRequest) =>
    run(async () => {
      const ownerId = owner(event);
      const cfg = config(req.connId);
      const progressId = typeof req.progressId === 'string' ? req.progressId : '';
      const outcome = await sessions.pgRunQuery(req, ownerId, progressId ? (payload, queryId) => {
        if (!event.sender.isDestroyed()) {
          event.sender.send(EVENT_QUERY_PROGRESS, { queryId, progressId, payload, loadedRows: payload.rowCount });
        }
      } : undefined);
      return { ...outcome, snapshotQueryId: snapshots.remember(event.sender, cfg, outcome) };
    }));

  ipcMain.handle(IPC.PG_PREPARE_MUTATION, (event, req: PgPrepareMutationRequest) =>
    run(async () => {
      config(req.connId);
      const ownerId = owner(event);
      const preview = await sessions.pgPrepareMutation(req, ownerId);
      if (event.sender.isDestroyed()) {
        sessions.pgReleaseOwner(ownerId);
        throw new PgDriverError('CANCELLED', '发起预演的窗口已关闭');
      }
      return preview;
    }));

  ipcMain.handle(IPC.PG_CONFIRM_MUTATION, (event, req: { planId: string; queryId?: string }) =>
    run(async () => {
      const response = await sessions.pgConfirmMutation(req.planId, owner(event), req.queryId);
      if (response.connectionId) {
        const cfg = config(response.connectionId);
        response.results = response.results.map(result => ({
          ...result, snapshotQueryId: snapshots.remember(event.sender, cfg, result),
        }));
      }
      return response;
    }));

  ipcMain.handle(IPC.PG_DISCARD_MUTATION, (event, planId: string) =>
    run(() => sessions.pgDiscardMutation(planId, owner(event))));

  return snapshots;
}
