import { createHash, randomUUID } from 'node:crypto';
import type { RedisDriver } from '@dbstudio/core-driver-redis';
import {
  REDIS_EDIT_BYTES, type RedisArg, type RedisCommandResult, type RedisMutationResult, type RedisReadOptions,
} from '@dbstudio/core-driver-redis/protocol';
import { isProduction, isRedisDb, type ConnectionConfig } from '@dbstudio/core-connection';
import type {
  RedisConfirmMutationRequest, RedisOperationRequest, RedisPrepareMutationRequest, RedisPrepareMutationResult,
  RedisReadRequest, RedisReadResult, RedisRunCommandRequest, RedisScanRequest, RedisScanResult,
} from '../shared/ipc-channels.js';
import { describeRedisError, RedisWorkspaceError } from './redis-errors.js';
import { logger } from './logger.js';

export type RedisSessionDriver = Pick<RedisDriver,
  'engine' | 'serverVersion' | 'connected' | 'connect' | 'ping' | 'close' | 'cancel' | 'abortQuery' | 'selectDb' |
  'scan' | 'read' | 'command' | 'prepareMutation' | 'commitMutation'>;

type PreparedMutation = Awaited<ReturnType<RedisSessionDriver['prepareMutation']>>;

interface RedisScope {
  connId: string;
  ownerId: number;
  db: number;
  driver: RedisSessionDriver;
}

export interface RedisContext {
  driver: RedisSessionDriver;
  checkWritable(policyEpoch?: number): void;
  config: ConnectionConfig;
  policyEpoch: number;
}

type UseSession = <T>(connId: string, action: (context: RedisContext) => Promise<T>, wasCancelled: () => boolean) => Promise<T>;

interface Cursor extends RedisScope {
  kind: 'scan' | 'read' | 'command';
  target: string;
  options: RedisReadOptions;
}

interface Plan extends RedisScope {
  mutation: PreparedMutation;
  policyEpoch: number;
  expiresAt: number;
}

interface Operation {
  ownerId: number;
  operationId: string;
  cancel(): Promise<boolean>;
  finished?: Promise<unknown>;
}

const PLAN_LIFETIME_MS = 60_000;
const MAX_CURSORS_PER_WINDOW = 64;
const SCAN_COMMANDS: Readonly<Record<string, number>> = { SCAN: 1, HSCAN: 2, SSCAN: 2, ZSCAN: 2 };

/** 只保留主进程签发的游标与预演，底层参数从不通过 UI 回传给驱动。 */
export class RedisWorkspace {
  private readonly cursors = new Map<string, Cursor>();
  private readonly plans = new Map<string, Plan>();
  private readonly active = new Map<string, Operation>();

  constructor(private readonly useSession: UseSession) {}

  selectDb(req: RedisOperationRequest, ownerId: number): Promise<{ db: number }> {
    return this.run(req, ownerId, async (scope, _context, checkActive) => {
      await scope.driver.selectDb(req.db);
      checkActive();
      this.remove(this.cursors, value => sameOwnerConnection(value, scope));
      this.remove(this.plans, value => sameOwnerConnection(value, scope));
      return { db: req.db };
    });
  }

  scan(req: RedisScanRequest, ownerId: number): Promise<RedisScanResult> {
    return this.run(req, ownerId, async (scope, _context, checkActive) => {
      const { pattern, match, type, count } = req;
      if (pattern !== undefined) validateBytes(pattern);
      if ((match !== undefined && match !== 'glob' && match !== 'prefix') ||
          (type !== undefined && typeof type !== 'string') || (count !== undefined && !Number.isSafeInteger(count))) {
        throw new RedisWorkspaceError('VALIDATION', 'Redis 扫描选项无效');
      }
      const target = JSON.stringify([pattern && digest(pattern), match, type, count]);
      const cursor = this.takeCursor(req.cursor, scope, 'scan', target)?.cursor;
      if (!cursor) this.remove(this.cursors, value => value.kind === 'scan' && sameOwnerConnection(value, scope) && value.db === scope.db);
      const page = await scope.driver.scan(req.db, { pattern, match, type, count, cursor });
      checkActive();
      return { ...page, cursor: page.cursor === '0' ? null : this.rememberCursor(scope, 'scan', target, { cursor: page.cursor }) };
    });
  }

  read(req: RedisReadRequest, ownerId: number): Promise<RedisReadResult> {
    return this.run(req, ownerId, async (scope, _context, checkActive) => {
      validateBytes(req.key);
      const target = digest(req.key);
      const options = this.takeCursor(req.cursor, scope, 'read', target);
      const { nextOffset, nextCursor, ...detail } = await scope.driver.read(req.db, req.key, options);
      checkActive();
      const cursor = nextOffset !== null || (nextCursor !== null && nextCursor !== '0')
        ? this.rememberCursor(scope, 'read', target, { offset: nextOffset ?? undefined, cursor: nextCursor ?? undefined })
        : null;
      return { ...detail, cursor };
    });
  }

  command(req: RedisRunCommandRequest, ownerId: number): Promise<RedisCommandResult> {
    return this.run(req, ownerId, async (scope, _context, checkActive) => {
      if (!Array.isArray(req.args) || req.args.length > 10) throw new RedisWorkspaceError('VALIDATION', 'Redis 命令参数数目无效');
      for (const arg of req.args) {
        if (typeof arg !== 'string') validateBytes(arg);
        else if (Buffer.byteLength(arg) > REDIS_EDIT_BYTES) throw new RedisWorkspaceError('VALIDATION', 'Redis 命令参数超限');
      }
      const args = [...req.args];
      const command = redisText(args[0]).toUpperCase();
      const position = Object.hasOwn(SCAN_COMMANDS, command) ? SCAN_COMMANDS[command] : undefined;
      let target = '';
      if (position !== undefined && args[position] !== undefined) {
        target = JSON.stringify([command, ...args.slice(1).filter((_value, index) => index + 1 !== position).map(digest)]);
        const cursor = redisText(args[position]);
        if (cursor !== '0') args[position] = this.takeCursor(cursor, scope, 'command', target)?.cursor ?? '';
      }
      const result = await scope.driver.command(req.db, args);
      checkActive();
      if (result.cursor === undefined || position === undefined) return result;
      if (!Array.isArray(result.value) || result.value.length !== 2 || !Array.isArray(result.value[1])) {
        throw new RedisWorkspaceError('REDIS_INVALID_REPLY', 'Redis 游标回执无效');
      }
      const cursor = result.cursor === '0' ? '0' : this.rememberCursor(scope, 'command', target, { cursor: result.cursor });
      // 游标响应的首项是服务端原始 token。保留响应结构，但只展示绑定后的句柄。
      return { ...result, value: [cursor, result.value[1]], cursor };
    });
  }

  prepare(req: RedisPrepareMutationRequest, ownerId: number): Promise<RedisPrepareMutationResult> {
    return this.run(req, ownerId, async (scope, context, checkActive) => {
      validateBytes(req.key);
      this.remove(this.plans, plan => sameOwnerConnection(plan, scope) || plan.expiresAt <= Date.now());
      context.checkWritable();
      const mutation = await scope.driver.prepareMutation(req.db, req.key, req.edit);
      checkActive();
      context.checkWritable(context.policyEpoch);
      const planId = randomUUID();
      this.plans.set(planId, { ...scope, mutation, policyEpoch: context.policyEpoch, expiresAt: Date.now() + PLAN_LIFETIME_MS });
      const { name, group, colorTag } = context.config;
      return { planId, preview: structuredClone(mutation.preview), environment: { name, group, colorTag, production: isProduction(context.config) } };
    });
  }

  confirm(req: RedisConfirmMutationRequest, ownerId: number): Promise<RedisMutationResult> {
    return this.run(req, ownerId, async (scope, context, checkActive) => {
      context.checkWritable();
      const plan = this.plans.get(req.planId);
      if (!plan || !sameScope(plan, scope)) throw new RedisWorkspaceError('SOURCE_CHANGED', 'Redis 预演无效、已使用或不属于当前窗口与 DB');
      if (plan.expiresAt <= Date.now()) {
        this.plans.delete(req.planId);
        throw new RedisWorkspaceError('SOURCE_CHANGED', 'Redis 预演已过期，请重新预演');
      }
      context.checkWritable(plan.policyEpoch);
      if (plan.mutation.preview.removesKey && req.acknowledgeKeyRemoval !== true) {
        throw new RedisWorkspaceError('VALIDATION', '此操作会移除键，请再次确认');
      }
      if (isProduction(context.config) && req.acknowledgeProduction !== true) {
        throw new RedisWorkspaceError('VALIDATION', '请确认生产环境写入');
      }
      this.plans.delete(req.planId);
      return scope.driver.commitMutation(plan.mutation, () => {
        checkActive();
        context.checkWritable(plan.policyEpoch);
        if (plan.expiresAt <= Date.now()) throw new RedisWorkspaceError('SOURCE_CHANGED', 'Redis 预演已过期，请重新预演');
      });
    });
  }

  discard(connId: string, planId: string, ownerId: number): boolean {
    const plan = this.plans.get(planId);
    return !!plan && plan.connId === connId && plan.ownerId === ownerId && this.plans.delete(planId);
  }

  invalidateConnection(connId: string): void {
    this.remove(this.cursors, cursor => cursor.connId === connId);
    this.invalidatePolicy(connId);
  }

  invalidatePolicy(connId: string): void {
    this.remove(this.plans, plan => plan.connId === connId);
  }

  releaseOwner(ownerId: number): void {
    this.remove(this.cursors, cursor => cursor.ownerId === ownerId);
    this.remove(this.plans, plan => plan.ownerId === ownerId);
    for (const operation of this.active.values()) if (operation.ownerId === ownerId) void operation.cancel();
  }

  async cancel(connId: string, operationId: string, ownerId: number): Promise<boolean> {
    const operation = this.active.get(connId);
    if (!operation || operation.ownerId !== ownerId || operation.operationId !== operationId) return false;
    this.remove(this.cursors, cursor => cursor.connId === connId && cursor.ownerId === ownerId);
    this.remove(this.plans, plan => plan.connId === connId && plan.ownerId === ownerId);
    const result = await operation.cancel();
    if (operation.finished) await Promise.allSettled([operation.finished]);
    return result;
  }

  async cancelConnection(connId: string): Promise<void> {
    const operation = this.active.get(connId);
    if (operation) await Promise.allSettled([operation.cancel(), operation.finished]);
  }

  private async run<T>(req: RedisOperationRequest, ownerId: number, action: (
    scope: RedisScope, context: RedisContext, checkActive: () => void,
  ) => Promise<T>): Promise<T> {
    if (!isRedisDb(req.db)) throw new RedisWorkspaceError('VALIDATION', 'Redis DB 编号必须是非负整数');
    if (req.operationId !== undefined && !validHandle(req.operationId)) throw new RedisWorkspaceError('VALIDATION', 'Redis 操作句柄无效');
    if (this.active.has(req.connId)) throw new RedisWorkspaceError('BUSY', 'Redis 连接正在使用');
    let driver: RedisSessionDriver | undefined;
    let cancelled = false;
    let stopping: Promise<boolean> | undefined;
    const checkActive = () => {
      if (cancelled) throw new RedisWorkspaceError('CANCELLED', 'Redis 操作已停止');
    };
    const operation: Operation = {
      ownerId,
      operationId: req.operationId ?? randomUUID(),
      cancel: async () => {
        cancelled = true;
        if (!driver) return true;
        stopping ??= this.stopDriver(driver);
        return stopping;
      },
    };
    this.active.set(req.connId, operation);
    try {
      const task = this.useSession(req.connId, async (context) => {
        checkActive();
        driver = context.driver;
        try {
          return await action({ connId: req.connId, ownerId, db: req.db, driver }, context, checkActive);
        } finally {
          // 在停止与原操作均收尾之后才交还会话的排他权。
          await stopping;
        }
      }, () => cancelled);
      operation.finished = task;
      return await task;
    } finally {
      this.active.delete(req.connId);
    }
  }

  private async stopDriver(driver: RedisSessionDriver): Promise<boolean> {
    const timer = setTimeout(() => driver.abortQuery(), 3000);
    timer.unref();
    try {
      return await driver.cancel();
    } catch (error) {
      logger.warn('Redis 停止操作失败', describeRedisError(error));
      driver.abortQuery();
      return true;
    } finally {
      clearTimeout(timer);
    }
  }

  private takeCursor(id: string | null | undefined, scope: RedisScope, kind: Cursor['kind'], target: string): RedisReadOptions | undefined {
    if (id == null) return undefined;
    const cursor = this.cursors.get(id);
    if (!cursor || !sameScope(cursor, scope) || cursor.kind !== kind || cursor.target !== target) {
      throw new RedisWorkspaceError('SOURCE_CHANGED', 'Redis 游标失效或与当前窗口和目标不匹配，请重新读取');
    }
    this.cursors.delete(id);
    return cursor.options;
  }

  private rememberCursor(scope: RedisScope, kind: Cursor['kind'], target: string, options: RedisReadOptions): string {
    const owned = [...this.cursors].filter(([, cursor]) => cursor.ownerId === scope.ownerId);
    if (owned.length >= MAX_CURSORS_PER_WINDOW) this.cursors.delete(owned[0][0]);
    const id = randomUUID();
    this.cursors.set(id, { ...scope, kind, target, options });
    return id;
  }

  private remove<T>(entries: Map<string, T>, predicate: (entry: T) => boolean): void {
    for (const [id, entry] of entries) if (predicate(entry)) entries.delete(id);
  }
}

export function validHandle(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128;
}

function validateBytes(value: unknown): asserts value is Uint8Array {
  if (!(value instanceof Uint8Array) || value.byteLength > REDIS_EDIT_BYTES) {
    throw new RedisWorkspaceError('VALIDATION', 'Redis 字节参数无效或超限');
  }
}

function sameOwnerConnection(left: RedisScope, right: RedisScope): boolean {
  return left.connId === right.connId && left.ownerId === right.ownerId;
}

function sameScope(left: RedisScope, right: RedisScope): boolean {
  return sameOwnerConnection(left, right) && left.db === right.db && left.driver === right.driver;
}

function digest(value: RedisArg): string {
  return createHash('sha256').update(value).digest('base64');
}

function redisText(arg: RedisArg | undefined): string {
  return typeof arg === 'string' ? arg : arg ? Buffer.from(arg).toString('utf8') : '';
}
