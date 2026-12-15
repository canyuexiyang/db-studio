import { randomUUID } from 'node:crypto';
import { isProduction, type ConnectionConfig } from '@dbstudio/core-connection';
import type { MongoDriver } from '@dbstudio/core-driver-mongodb';
import { MONGO_RETAINED_ROWS, type MongoCollectionRef, type MongoDocumentDetail, type MongoMutationResult, type MongoPage } from '@dbstudio/core-driver-mongodb/protocol';
import type {
  MongoConfirmMutationRequest, MongoCursorRequest, MongoDatabaseRequest, MongoDiscardMutationRequest,
  MongoDocumentRequest, MongoPrepareMutationRequest, MongoPrepareMutationResult, MongoQueryRequest, MongoRequest,
  MongoTargetRequest, MongoWorkspaceRequest, MongoWorkspaceTargetRequest,
} from '../shared/ipc-channels.js';
import { logger } from './logger.js';
import { describeMongoError, MongoWorkspaceError } from './mongo-errors.js';

export type MongoSessionDriver = Pick<MongoDriver,
  'engine' | 'role' | 'setOnRoleChange' | 'serverVersion' | 'connected' | 'connect' | 'ping' | 'close' | 'cancel' | 'abortQuery' |
  'listDatabases' | 'listCollections' | 'listIndexes' | 'query' | 'nextPage' | 'closeCursor' | 'readDocument' |
  'prepareMutation' | 'applyMutation' | 'releaseDocuments'>;

export interface MongoContext {
  driver: MongoSessionDriver;
  config: ConnectionConfig;
  policyEpoch: number;
  checkWritable(policyEpoch?: number): void;
}

type UseSession = <T>(connId: string, action: (context: MongoContext) => Promise<T>, cancelled: () => boolean) => Promise<T>;

interface Plan {
  id: string;
  expiresAt: number;
  policyEpoch: number;
  rowToken: string;
  mutation: Awaited<ReturnType<MongoSessionDriver['prepareMutation']>>;
}

interface Workspace {
  connId: string;
  ownerId: number;
  target: MongoCollectionRef;
  driver: MongoSessionDriver;
  cursor?: { handle: string; driverToken: string };
  rows: Map<string, string>;
  detail?: { handle: string; driverToken: string; rowToken: string };
  plan?: Plan;
}

interface Operation {
  ownerId: number;
  id: string;
  scope: string | undefined;
  stop(): Promise<boolean>;
  finished?: Promise<unknown>;
}

const MAX_WORKSPACES_PER_WINDOW = 64;
const PLAN_LIFETIME_MS = 60_000;
const STOP_TIMEOUT_MS = 3000;

/** 驱动保留 BSON。主进程生成跨 IPC 的令牌并绑定窗口、标签、目标和物理会话。 */
export class MongoWorkspace {
  private readonly states = new Map<string, Workspace>();
  private readonly operations = new Map<string, Operation>();

  constructor(private readonly useSession: UseSession) {}

  listDatabases(req: MongoRequest, ownerId: number): Promise<string[]> {
    return this.run(req, ownerId, async ({ driver }, checkActive) => {
      const result = await driver.listDatabases();
      checkActive();
      return result;
    });
  }

  listCollections(req: MongoDatabaseRequest, ownerId: number) {
    return this.run(req, ownerId, async ({ driver }, checkActive) => {
      const result = await driver.listCollections(req.database);
      checkActive();
      return result;
    });
  }

  listIndexes(req: MongoTargetRequest, ownerId: number) {
    return this.run(req, ownerId, async ({ driver }, checkActive) => {
      const result = await driver.listIndexes(req.target);
      checkActive();
      return result;
    });
  }

  query(req: MongoQueryRequest, ownerId: number): Promise<MongoPage> {
    const key = workspaceKey(req, ownerId);
    return this.run(req, ownerId, async ({ driver }, checkActive) => {
      await this.releaseState(key);
      if ([...this.states.values()].filter(state => state.ownerId === ownerId).length >= MAX_WORKSPACES_PER_WINDOW) {
        throw new MongoWorkspaceError('BUSY', '当前窗口打开的 MongoDB 工作区过多，请关闭部分标签');
      }
      checkActive();
      const state: Workspace = { connId: req.connId, ownerId, target: { ...req.target }, driver, rows: new Map() };
      this.states.set(key, state);
      try {
        const result = this.acceptPage(state, await driver.query(req.target, req.options));
        checkActive();
        return result;
      } catch (error) {
        await this.releaseState(key);
        throw error;
      }
    }, key);
  }

  nextPage(req: MongoCursorRequest, ownerId: number): Promise<MongoPage> {
    const key = workspaceKey(req, ownerId);
    return this.run(req, ownerId, async ({ driver }, checkActive) => {
      const state = this.requireState(req, key, driver);
      const cursor = state.cursor;
      if (!cursor || cursor.handle !== req.cursor) throw invalidSource('游标');
      state.cursor = undefined;
      try {
        const result = this.acceptPage(state, await driver.nextPage(cursor.driverToken));
        checkActive();
        return result;
      } catch (error) {
        await this.closeStoredCursor(state, cursor.driverToken);
        throw error;
      }
    }, key);
  }

  closeCursor(req: MongoCursorRequest, ownerId: number): Promise<boolean> {
    const key = workspaceKey(req, ownerId);
    return this.run(req, ownerId, async ({ driver }) => {
      const state = this.requireState(req, key, driver);
      if (state.cursor?.handle !== req.cursor) return false;
      const token = state.cursor.driverToken;
      state.cursor = undefined;
      await driver.closeCursor(token);
      return true;
    }, key);
  }

  readDocument(req: MongoDocumentRequest, ownerId: number): Promise<MongoDocumentDetail> {
    const key = workspaceKey(req, ownerId);
    return this.run(req, ownerId, async ({ driver }, checkActive) => {
      const state = this.requireState(req, key, driver);
      const row = state.rows.get(req.rowToken);
      if (!row) throw invalidSource('文档');
      state.detail = undefined;
      state.plan = undefined;
      const document = await driver.readDocument(state.target, row);
      checkActive();
      return this.acceptDetail(state, req.rowToken, document);
    }, key);
  }

  prepare(req: MongoPrepareMutationRequest, ownerId: number): Promise<MongoPrepareMutationResult> {
    const key = workspaceKey(req, ownerId);
    return this.run(req, ownerId, async (context, checkActive) => {
      context.checkWritable();
      const state = this.requireState(req, key, context.driver);
      const row = state.rows.get(req.rowToken);
      const detail = state.detail;
      if (!row || !detail || detail.rowToken !== req.rowToken || detail.handle !== req.detailToken) throw invalidSource('文档详情');
      state.plan = undefined;
      const mutation = await state.driver.prepareMutation(state.target, row, req.edits, detail.driverToken);
      checkActive();
      context.checkWritable(context.policyEpoch);
      const id = randomUUID();
      state.plan = { id, mutation, policyEpoch: context.policyEpoch, rowToken: req.rowToken, expiresAt: Date.now() + PLAN_LIFETIME_MS };
      const { group, colorTag } = context.config;
      return { planId: id, preview: structuredClone(mutation.preview), environment: { group, colorTag, production: isProduction(context.config) } };
    }, key);
  }

  confirm(req: MongoConfirmMutationRequest, ownerId: number): Promise<MongoMutationResult> {
    const key = workspaceKey(req, ownerId);
    return this.run(req, ownerId, async (context, checkActive) => {
      context.checkWritable();
      const state = this.requireState(req, key, context.driver);
      const plan = state.plan;
      if (!plan || plan.id !== req.planId) throw invalidSource('预演');
      if (plan.expiresAt <= Date.now()) {
        state.plan = undefined;
        throw invalidSource('预演');
      }
      context.checkWritable(plan.policyEpoch);
      if (isProduction(context.config) && req.acknowledgeProduction !== true) {
        throw new MongoWorkspaceError('VALIDATION', '请确认生产环境写入');
      }
      state.plan = undefined;
      state.detail = undefined;
      const result = await state.driver.applyMutation(plan.mutation, () => {
        checkActive();
        context.checkWritable(plan.policyEpoch);
        if (plan.expiresAt <= Date.now()) throw invalidSource('预演');
      });
      // 已送出的写入以驱动返回的真实回执为准，取消不能覆盖结果。
      if (result.status === 'applied' && result.document) {
        return { ...result, document: this.acceptDetail(state, plan.rowToken, result.document) };
      }
      return result;
    }, key);
  }

  discard(req: MongoDiscardMutationRequest, ownerId: number): boolean {
    const state = this.states.get(workspaceKey(req, ownerId));
    if (!state || !sameTarget(state.target, req.target) || state.plan?.id !== req.planId) return false;
    state.plan = undefined;
    return true;
  }

  async releaseWorkspace(req: MongoWorkspaceRequest, ownerId: number): Promise<boolean> {
    const key = workspaceKey(req, ownerId);
    const operation = this.operations.get(req.connId);
    if (operation?.scope === key) await Promise.allSettled([operation.stop(), operation.finished]);
    return this.releaseState(key);
  }

  async releaseOwner(ownerId: number): Promise<void> {
    const states = [...this.states].filter(([, state]) => state.ownerId === ownerId);
    const operations = [...this.operations.values()].filter(operation => operation.ownerId === ownerId);
    await Promise.allSettled(operations.flatMap(operation => [operation.stop(), operation.finished]));
    await Promise.all(states.map(([key, state]) => this.states.get(key) === state && this.releaseState(key)));
  }

  async cancel(connId: string, operationId: string, ownerId: number): Promise<boolean> {
    const operation = this.operations.get(connId);
    if (!operation || operation.ownerId !== ownerId || operation.id !== operationId) return false;
    const stopped = await operation.stop();
    await Promise.allSettled([operation.finished]);
    return stopped;
  }

  async cancelConnection(connId: string): Promise<void> {
    const operation = this.operations.get(connId);
    if (operation) await Promise.allSettled([operation.stop(), operation.finished]);
  }

  invalidatePolicy(connId: string): void {
    for (const state of this.states.values()) if (state.connId === connId) state.plan = undefined;
  }

  async invalidateConnection(connId: string): Promise<void> {
    await Promise.all([...this.states].filter(([, state]) => state.connId === connId).map(([key]) => this.releaseState(key)));
  }

  private async run<T>(req: MongoRequest, ownerId: number, action: (context: MongoContext, checkActive: () => void) => Promise<T>, scope?: string): Promise<T> {
    if (this.operations.has(req.connId)) throw new MongoWorkspaceError('BUSY', 'MongoDB 连接正在使用');
    let driver: MongoSessionDriver | undefined;
    let cancelled = false;
    let stopping: Promise<boolean> | undefined;
    const checkActive = () => {
      if (cancelled) throw new MongoWorkspaceError('CANCELLED', 'MongoDB 操作已停止');
    };
    const operation: Operation = { ownerId, id: req.operationId ?? randomUUID(), scope, stop: async () => {
      cancelled = true;
      const state = scope === undefined ? undefined : this.states.get(scope);
      if (state) state.plan = undefined;
      if (!driver) return true;
      stopping ??= this.stopDriver(driver);
      return stopping;
    } };
    this.operations.set(req.connId, operation);
    try {
      const task = this.useSession(req.connId, async (context) => {
        try {
          checkActive();
          driver = context.driver;
          return await action(context, checkActive);
        } finally {
          await stopping;
          const state = cancelled && scope !== undefined ? this.states.get(scope) : undefined;
          if (state) await this.closeStoredCursor(state);
        }
      }, () => cancelled);
      operation.finished = task;
      return await task;
    } finally {
      this.operations.delete(req.connId);
    }
  }

  private async stopDriver(driver: MongoSessionDriver): Promise<boolean> {
    const timer = setTimeout(() => driver.abortQuery(), STOP_TIMEOUT_MS);
    timer.unref();
    try {
      return await driver.cancel();
    } catch (error) {
      logger.warn('MongoDB 停止操作失败', describeMongoError(error));
      driver.abortQuery();
      return true;
    } finally {
      clearTimeout(timer);
    }
  }

  private requireState(req: MongoWorkspaceTargetRequest, key: string, driver: MongoSessionDriver): Workspace {
    const state = this.states.get(key);
    if (!state || state.driver !== driver || !sameTarget(state.target, req.target)) throw invalidSource('工作区');
    return state;
  }

  private acceptPage(state: Workspace, page: MongoPage): MongoPage {
    state.cursor = page.cursor === null ? undefined : { handle: randomUUID(), driverToken: page.cursor };
    const rows = page.rows.map(({ token }) => {
      if (token === null) return { token };
      const handle = randomUUID();
      state.rows.set(handle, token);
      return { token: handle };
    });
    const expired: string[] = [];
    for (const [handle, original] of state.rows) {
      if (state.rows.size <= MONGO_RETAINED_ROWS) break;
      state.rows.delete(handle);
      expired.push(original);
      if (state.detail?.rowToken === handle) state.detail = undefined;
      if (state.plan?.rowToken === handle) state.plan = undefined;
    }
    if (expired.length) state.driver.releaseDocuments(expired);
    return { ...page, rows, cursor: state.cursor?.handle ?? null };
  }

  private acceptDetail(state: Workspace, rowToken: string, document: MongoDocumentDetail): MongoDocumentDetail {
    state.detail = document.token === null ? undefined : { handle: randomUUID(), driverToken: document.token, rowToken };
    return { ...document, token: state.detail?.handle ?? null };
  }

  private async releaseState(key: string): Promise<boolean> {
    const state = this.states.get(key);
    if (!state) return false;
    this.states.delete(key);
    state.driver.releaseDocuments([...state.rows.values()]);
    await this.closeStoredCursor(state);
    return true;
  }

  private async closeStoredCursor(state: Workspace, previous?: string): Promise<void> {
    const token = state.cursor?.driverToken ?? previous;
    state.cursor = undefined;
    if (token === undefined) return;
    try {
      await state.driver.closeCursor(token);
    } catch (error) {
      logger.warn('MongoDB 游标释放失败', describeMongoError(error));
    }
  }
}

function invalidSource(label: string): MongoWorkspaceError {
  return new MongoWorkspaceError('SOURCE_CHANGED', `MongoDB ${label}已失效或归属不匹配，请重新读取后再试`);
}

function workspaceKey(req: MongoWorkspaceRequest, ownerId: number): string {
  return JSON.stringify([ownerId, req.connId, req.workspaceId]);
}

function sameTarget(left: MongoCollectionRef, right: MongoCollectionRef): boolean {
  return left.database === right.database && left.collection === right.collection && left.kind === right.kind;
}
