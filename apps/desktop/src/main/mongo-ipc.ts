import type { IpcMainInvokeEvent } from 'electron';
import { isMongoDatabaseName } from '@dbstudio/core-connection';
import {
  IPC, type IpcResult, type MongoConfirmMutationRequest, type MongoCursorRequest, type MongoDatabaseRequest,
  type MongoDiscardMutationRequest, type MongoDocumentRequest, type MongoPrepareMutationRequest,
  type MongoQueryRequest, type MongoRequest, type MongoTargetRequest, type MongoWorkspaceRequest,
} from '../shared/ipc-channels.js';
import type { HandlerDeps } from './ipc-handlers.js';
import { MongoWorkspaceError } from './mongo-errors.js';

type Wrap = <T>(action: () => Promise<T> | T) => Promise<IpcResult<T>>;

export function registerMongoIpcHandlers({ ipcMain, connections, sessions }: HandlerDeps, wrap: Wrap): void {
  const observed = new WeakSet<object>();
  const workspace = sessions.mongo;
  const targetKeys = ['workspaceId', 'target'];

  function register<R extends MongoRequest, T>(channel: string, fields: string[], action: (request: R, ownerId: number) => T) {
    ipcMain.handle(channel, (event: IpcMainInvokeEvent, input: unknown) => wrap(() => {
      const sender = event?.sender;
      if (!sender || !Number.isSafeInteger(sender.id) || sender.isDestroyed() || !sender.mainFrame || event.senderFrame !== sender.mainFrame) {
        throw new MongoWorkspaceError('VALIDATION', '无法确认发起 MongoDB 操作的窗口');
      }
      const req = requestObject(input, ['connId', 'operationId', ...fields]);
      validateHandle(req.connId);
      if (req.operationId !== undefined || channel === IPC.MONGO_CANCEL) validateHandle(req.operationId);
      const config = connections.get(req.connId);
      if (!config) throw new MongoWorkspaceError('NOT_FOUND', '连接不存在');
      if (config.type !== 'mongodb') throw new MongoWorkspaceError('NOT_IMPLEMENTED', '此操作仅适用于 MongoDB 连接');
      for (const field of ['workspaceId', 'cursor', 'rowToken', 'detailToken', 'planId']) {
        if (fields.includes(field)) validateHandle(req[field]);
      }
      if (fields.includes('database') && !isMongoDatabaseName(req.database)) throw invalidRequest();
      if (fields.includes('target')) {
        const target = requestObject(req.target, ['database', 'collection', 'kind']);
        if (!isMongoDatabaseName(target.database) || typeof target.collection !== 'string' ||
            !target.collection || target.collection.length > 255 || target.collection.includes('\0') ||
            (target.kind !== 'collection' && target.kind !== 'view' && target.kind !== 'other')) throw invalidRequest();
      }
      if (fields.includes('options')) requestObject(req.options, ['filter', 'projection', 'sort', 'pipeline', 'paths']);
      if (fields.includes('edits')) {
        if (!Array.isArray(req.edits) || req.edits.length > 100) throw invalidRequest();
        for (const edit of req.edits) requestObject(edit, ['path', 'value']);
      }
      if (req.acknowledgeProduction !== undefined && typeof req.acknowledgeProduction !== 'boolean') throw invalidRequest();
      if (!observed.has(sender)) {
        observed.add(sender);
        const ownerId = sender.id;
        const release = () => { void workspace.releaseOwner(ownerId); };
        sender.once('destroyed', release);
        sender.on('render-process-gone', release);
        sender.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => {
          if (isMainFrame && !isSameDocument) release();
        });
      }
      // 以上只验证传输结构。查询与补丁的 BSON 类型和读写规则由驱动校验。
      return action(req as unknown as R, sender.id);
    }));
  }

  register(IPC.MONGO_LIST_DATABASES, [], (req: MongoRequest, owner) => workspace.listDatabases(req, owner));
  register(IPC.MONGO_LIST_COLLECTIONS, ['database'], (req: MongoDatabaseRequest, owner) => workspace.listCollections(req, owner));
  register(IPC.MONGO_LIST_INDEXES, ['target'], (req: MongoTargetRequest, owner) => workspace.listIndexes(req, owner));
  register(IPC.MONGO_QUERY, [...targetKeys, 'options'], (req: MongoQueryRequest, owner) => workspace.query(req, owner));
  register(IPC.MONGO_NEXT_PAGE, [...targetKeys, 'cursor'], (req: MongoCursorRequest, owner) => workspace.nextPage(req, owner));
  register(IPC.MONGO_CLOSE_CURSOR, [...targetKeys, 'cursor'], (req: MongoCursorRequest, owner) => workspace.closeCursor(req, owner));
  register(IPC.MONGO_READ_DOCUMENT, [...targetKeys, 'rowToken'], (req: MongoDocumentRequest, owner) => workspace.readDocument(req, owner));
  register(IPC.MONGO_PREPARE_MUTATION, [...targetKeys, 'rowToken', 'detailToken', 'edits'],
    (req: MongoPrepareMutationRequest, owner) => workspace.prepare(req, owner));
  register(IPC.MONGO_CONFIRM_MUTATION, [...targetKeys, 'planId', 'acknowledgeProduction'],
    (req: MongoConfirmMutationRequest, owner) => workspace.confirm(req, owner));
  register(IPC.MONGO_DISCARD_MUTATION, [...targetKeys, 'planId'], (req: MongoDiscardMutationRequest, owner) => workspace.discard(req, owner));
  register(IPC.MONGO_CANCEL, [], (req: MongoRequest & { operationId: string }, owner) => workspace.cancel(req.connId, req.operationId, owner));
  register(IPC.MONGO_RELEASE_WORKSPACE, ['workspaceId'], (req: MongoWorkspaceRequest, owner) => workspace.releaseWorkspace(req, owner));
}

function invalidRequest(): MongoWorkspaceError {
  return new MongoWorkspaceError('VALIDATION', 'MongoDB 请求参数无效');
}

function requestObject(value: unknown, allowed: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype ||
      Object.keys(value).some(key => !allowed.includes(key))) throw invalidRequest();
  return value as Record<string, unknown>;
}

function validateHandle(value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128 || value.includes('\0')) throw invalidRequest();
}
