/**
 * 连接配置持久化 —— 落盘到 userData/connections.json
 *
 * 红线（PRD §11 / 评审工程验收项）：
 *  1. **绝不明文落盘密码**。密码一律经 safeStorage 加密成 base64 存 `passwordEnc`。
 *  2. safeStorage 不可用时 → 强制 `promptEveryTime=true` 且不落任何密文。
 *  3. 落盘前用 `scanForPlaintextSecrets()` 自检，扫到可疑明文就拒绝写入。
 *     这是防御性设计：宁可拒绝保存，也不能把密码写进用户磁盘。
 *
 * 这个文件刻意**不 import electron** —— safeStorage 通过参数注入，
 * 于是它可以在单测里用替身驱动，不必起 Electron 进程。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, copyFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  defaultConnectionConfig,
  validateConnectionConfig,
  hasBlockingError,
  type ConnectionConfig,
  type DbType,
} from '@dbstudio/core-connection';
import {
  SecretStore,
  sealSecrets,
  openSecrets,
  scanForPlaintextSecrets,
} from '@dbstudio/core-secret';
import type { ConnectionCredentials } from '../shared/ipc-channels.js';
import { databaseAuthTargetChanged, sshAuthTargetChanged, usesNoDatabaseAuth } from '../shared/connection-target.js';
import { readPgTlsOptions } from './pg-driver-factory.js';
import { readRedisTlsOptions } from './redis-driver-factory.js';
import { readMongoTlsOptions } from './mongo-driver-factory.js';

export const CONNECTIONS_FILE = 'connections.json';
export const CONNECTIONS_VERSION = 1;

export interface ConnectionsFile {
  version: number;
  connections: ConnectionConfig[];
}

/** 保存连接时的入参：明文密码只在内存里出现一次，绝不进磁盘 */
export interface SaveConnectionInput extends ConnectionCredentials {
  config: Omit<ConnectionConfig, 'passwordEnc' | 'promptEveryTime'> & {
    passwordEnc?: string | null;
    promptEveryTime?: boolean;
  };
  /** 显式要求"每次手输" */
  promptEveryTime?: boolean;
  /**
   * 创建副本：源连接 id。新建连接时把源连接的密文**按字节复制**过来。
   *
   * 为什么需要这个字段：密文只在主进程里，渲染层的 `passwordEnc` 是 '' 占位符，
   * 无法把"原连接存过的密码"带进新连接。没有它，副本只能是条没密码的连接
   * （校验会直接拒绝），用户被迫重输一遍谁都记不住的密码。
   */
  copySecretsFrom?: string | null;
}

export class PlaintextSecretError extends Error {
  constructor(readonly fields: string[]) {
    super(`拒绝保存：检测到疑似明文密码字段 ${fields.join(', ')}。密码必须经 safeStorage 加密，绝不明文落盘。`);
    this.name = 'PlaintextSecretError';
  }
}

export class ConnectionStore {
  private readonly file: string;
  private list: ConnectionConfig[] = [];
  /**
   * 0.8.0（P1-8）：上一次从磁盘加载时遇到的问题（损坏 / 版本不兼容）。
   *
   * 🔴 为什么要留痕：旧实现在解析失败时静默 `return []` —— 用户的连接「全部消失」，
   *    却没有任何提示，会以为数据被清空而反复重配，也不知道原文件其实还在。
   *    现在：损坏时先把原文件备份成 `.bak.<时间戳>` 再降级为空，并把这件事记下来，
   *    由 UI 在启动时如实告知（含备份路径）。null = 一切正常。
   */
  private lastLoadProblem: { kind: 'corrupt' | 'version'; backupPath: string | null; message: string } | null = null;

  constructor(
    userDataDir: string,
    private readonly secrets: SecretStore,
  ) {
    this.file = join(userDataDir, CONNECTIONS_FILE);
    mkdirSync(dirname(this.file), { recursive: true });
    this.list = this.readFromDisk();
  }

  // ---------- 读 ----------

  /**
   * 把当前配置文件备份成 `connections.json.bak.<时间戳>`，返回备份路径（失败返回 null）。
   * 🔴 用 copyFileSync 而不是 rename：原文件保持不动（用户可能想自己看），备份是副本。
   */
  private backupCorruptFile(): string | null {
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const bak = `${this.file}.bak.${stamp}`;
      copyFileSync(this.file, bak);
      return bak;
    } catch {
      // 备份失败不阻断启动 —— 降级为空仍要让应用能起来，只是丢了取证副本
      return null;
    }
  }

  private readFromDisk(): ConnectionConfig[] {
    if (!existsSync(this.file)) return [];
    let raw: ConnectionsFile;
    try {
      raw = JSON.parse(readFileSync(this.file, 'utf8')) as ConnectionsFile;
    } catch (e) {
      // 文件损坏：备份后当作没有连接，并留痕供 UI 告知（绝不静默清空）
      const backupPath = this.backupCorruptFile();
      this.lastLoadProblem = {
        kind: 'corrupt',
        backupPath,
        message: `连接配置文件已损坏，无法解析（${e instanceof Error ? e.message : String(e)}）。` +
          (backupPath ? `原文件已备份到 ${backupPath}` : '备份失败，原文件仍在原位。'),
      };
      return [];
    }
    if (raw.version !== CONNECTIONS_VERSION) {
      // 版本不兼容：不猜格式，备份后降级为空并留痕
      const backupPath = this.backupCorruptFile();
      this.lastLoadProblem = {
        kind: 'version',
        backupPath,
        message: `连接配置文件版本不兼容（文件 version=${raw.version}，本程序期望 ${CONNECTIONS_VERSION}）。` +
          (backupPath ? `原文件已备份到 ${backupPath}` : '备份失败，原文件仍在原位。'),
      };
      return [];
    }
    if (!Array.isArray(raw.connections)) {
      const backupPath = this.backupCorruptFile();
      this.lastLoadProblem = {
        kind: 'corrupt',
        backupPath,
        message: '连接配置文件结构异常（connections 不是数组）。' +
          (backupPath ? `原文件已备份到 ${backupPath}` : '备份失败，原文件仍在原位。'),
      };
      return [];
    }
    return raw.connections.map((c) => normalizeConfig(c));
  }

  /** 0.8.0（P1-8）：供 UI 启动时读取「上次加载是否有问题」，读完即可清除（只告知一次） */
  takeLoadProblem(): { kind: string; backupPath: string | null; message: string } | null {
    const p = this.lastLoadProblem;
    this.lastLoadProblem = null;
    return p;
  }

  /** 配置文件路径（UI 的「在访达中显示」用） */
  get filePath(): string {
    return this.file;
  }

  listConnections(): ConnectionConfig[] {
    return this.list.map((c) => ({ ...c }));
  }

  get(id: string): ConnectionConfig | null {
    const hit = this.list.find((c) => c.id === id);
    return hit ? { ...hit } : null;
  }

  // ---------- 写 ----------

  /**
   * 原子写：先写临时文件再 rename。
   * 防止写到一半崩溃导致连接配置全丢 —— 对自用工具来说这是最疼的事故。
   */
  private writeToDisk(connections = this.list): void {
    const payload: ConnectionsFile = {
      version: CONNECTIONS_VERSION,
      connections,
    };

    // 落盘前自检：扫到明文凭据直接抛，绝不写下去
    const leaked = scanForPlaintextSecrets(payload.connections);
    if (leaked.length > 0) throw new PlaintextSecretError(leaked);

    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
    renameSync(tmp, this.file);
  }

  /**
   * 创建副本时的密文来源。没传返回 undefined（普通新建）；传了但找不到 → 抛。
   *
   * ⚠️ 只允许**新建**时走这条路径（调用方已保证 existing 不存在）：
   *    更新一条已有连接时又从别处复制密文，等于悄悄换了它的密码来源。
   */
  private resolveCopySource(id: string | null | undefined): ConnectionConfig | undefined {
    if (!id) return undefined;
    const src = this.list.find((c) => c.id === id);
    if (!src) {
      throw Object.assign(new Error(`创建副本失败：源连接不存在（${id}）`), { code: 'VALIDATION' });
    }
    return src;
  }

  /**
   * 新增或更新一条连接。
   * 明文密码在这里加密，之后就不再以明文形式存在于任何持久化路径。
   */
  async save(input: SaveConnectionInput, intent: 'create' | 'upsert' = 'upsert'): Promise<ConnectionConfig> {
    if (input.config.type === 'mongodb') {
      const leaked = scanForPlaintextSecrets(input.config);
      if (leaked.length) throw new PlaintextSecretError(leaked);
      if (input.sshPassword != null || input.passphrase != null) throw new Error('MongoDB 首版仅支持直连，不能保存 SSH 凭据');
    }
    const duplicate = () => Object.assign(new Error('连接 ID 已存在，无法新建连接'), { code: 'VALIDATION' });
    const existing = this.list.find((c) => c.id === input.config.id);
    if (intent === 'create' && existing) throw duplicate();
    /**
     * 密文来源：
     *  - 更新：这条连接自己（prevFields 沿用）；
     *  - 创建副本（P1-8）：源连接，密文**原样复制**。
     *
     * 🔴 「找不到源连接」必须报错，不能静默降级成"没有密码"再交给校验器 ——
     *    那样用户看到的是「password 未保存密码」，完全猜不到是副本源丢了。
     */
    const copyFrom = existing ? undefined : this.resolveCopySource(input.copySecretsFrom);
    const secretBase = existing ?? copyFrom;
    const base = normalizeConfig(input.config as ConnectionConfig);
    const noDatabaseAuth = usesNoDatabaseAuth(base);
    if (noDatabaseAuth && input.password != null) throw new Error(`无认证 ${base.type === 'mongodb' ? 'MongoDB' : 'Redis'} 连接不能传入密码`);
    const dbTargetChanged = !!secretBase && databaseAuthTargetChanged(secretBase, base);
    const sshTargetChanged = !!secretBase && sshAuthTargetChanged(secretBase, base);
    const previousDb = dbTargetChanged ? undefined : secretBase;
    const previousSsh = sshTargetChanged || base.type === 'mongodb' ? undefined : secretBase?.ssh;
    const dbPrompt = !noDatabaseAuth && ((dbTargetChanged && !input.password) ||
      (input.promptEveryTime ?? (input.password === undefined && previousDb?.promptEveryTime === true)));
    const [dbSecrets, sshSecrets] = await Promise.all([
      this.seal({ password: dbPrompt ? null : input.password }),
      this.seal({ password: input.sshPassword, passphrase: input.passphrase }),
    ]);
    const promptEveryTime = dbPrompt || dbSecrets.promptEveryTime;
    const sshPrompt = input.sshPassword === undefined && input.passphrase === undefined &&
      (previousSsh?.promptEveryTime || (!secretBase && base.ssh.enabled && base.ssh.promptEveryTime === true));
    const changedSshNeedsPassword = sshTargetChanged && base.ssh.enabled && base.ssh.authType === 'password' && !input.sshPassword;
    const changedSshNeedsPassphrase = sshTargetChanged && base.ssh.enabled && base.ssh.authType === 'privateKey' &&
      secretBase?.ssh.privateKeyPath === base.ssh.privateKeyPath && !input.passphrase &&
      Boolean(secretBase?.ssh.passphraseEnc || secretBase?.ssh.promptEveryTime);
    const cfg: ConnectionConfig = {
      ...base,
      ...(copyFrom && (base.type === 'redis' || base.type === 'mongodb') ? { readOnly: true } : {}),
      passwordEnc: noDatabaseAuth || promptEveryTime ? null : input.password === undefined ? previousDb?.passwordEnc ?? null : dbSecrets.passwordEnc,
      promptEveryTime,
      ssh: {
        ...base.ssh,
        passwordEnc: sshSecrets.promptEveryTime ? null : input.sshPassword === undefined ? previousSsh?.passwordEnc ?? null : sshSecrets.passwordEnc,
        passphraseEnc: sshSecrets.promptEveryTime ? null : input.passphrase === undefined ? previousSsh?.passphraseEnc ?? null : sshSecrets.passphraseEnc,
        promptEveryTime: sshPrompt || changedSshNeedsPassword || changedSshNeedsPassphrase ||
          (sshSecrets.promptEveryTime && (base.ssh.authType === 'password' || Boolean(input.passphrase || previousSsh?.passphraseEnc))) || undefined,
      },
    };

    // ⚠️ 校验必须放在【凭据合并之后】：校验器要求 passwordEnc 或 promptEveryTime
    // 至少一个成立，新建连接时这两项恰恰是在上面这一步才填上的。
    const issues = validateConnectionConfig(cfg);
    if (hasBlockingError(issues)) {
      throw new Error(
        `连接配置校验未通过：${issues
          .filter((i) => i.level === 'error')
          .map((i) => `${i.field} ${i.message}`)
          .join('；')}`,
      );
    }

    if (cfg.type === 'postgresql') await readPgTlsOptions(cfg);
    if (cfg.type === 'redis') await readRedisTlsOptions(cfg);
    if (cfg.type === 'mongodb') await readMongoTlsOptions(cfg);

    const next = [...this.list];
    const idx = next.findIndex((c) => c.id === cfg.id);
    if (intent === 'create' && idx >= 0) throw duplicate();
    // 密钥和 TLS 文件读取期间可能有另一份更新先落盘，不能覆盖已确认的新目标。
    if (next[idx] !== existing) throw Object.assign(new Error('连接配置已变化，请重新打开后保存'), { code: 'BUSY' });
    if (idx >= 0) next[idx] = cfg;
    else next.push(cfg);
    this.writeToDisk(next);
    this.list = next;
    return { ...cfg };
  }

  private async seal(input: { password?: string | null; passphrase?: string | null }) {
    // 手输模式和仅编辑连接参数都没有新凭据需要加密，旧密文由 save 按认证目标保留。
    if (!input.password && !input.passphrase) {
      return { passwordEnc: null, passphraseEnc: null, promptEveryTime: false };
    }
    try {
      return await sealSecrets(this.secrets, input);
    } catch {
      // 钥匙串在探测后也可能拒绝加密，此时仅允许按次输入。
      return { passwordEnc: null, passphraseEnc: null, promptEveryTime: true };
    }
  }

  remove(id: string): boolean {
    const before = this.list.length;
    this.list = this.list.filter((c) => c.id !== id);
    if (this.list.length === before) return false;
    this.writeToDisk();
    return true;
  }

  /** 取明文密码用于建连。promptEveryTime 的连接返回 null（由 UI 弹窗索取） */
  async passwordFor(id: string): Promise<string | null> {
    const cfg = this.get(id);
    if (!cfg || usesNoDatabaseAuth(cfg)) return null;
    const { password } = await openSecrets(this.secrets, {
      passwordEnc: cfg.passwordEnc,
      passphraseEnc: null,
      promptEveryTime: cfg.promptEveryTime,
    });
    return password;
  }

  /**
   * 取 SSH 凭据（明文，仅在内存里存在一次）。
   *
   * SSH 用的是**另一套**凭据：SSH 密码与私钥 passphrase，跟数据库密码无关。
   * 这里刻意不复用 passwordFor —— 两个东西混在一起最容易出现的 bug 是
   * "拿数据库密码去登 SSH"，报错还是含糊的认证失败。
   */
  async sshCredentialsFor(
    cfg: ConnectionConfig,
    input: ConnectionCredentials = {},
  ): Promise<{ password: string | null; passphrase: string | null }> {
    if (!cfg.ssh?.enabled) return { password: null, passphrase: null };
    const isPassword = cfg.ssh.authType === 'password';
    const stored = await openSecrets(this.secrets, {
      passwordEnc: isPassword && input.sshPassword === undefined ? cfg.ssh.passwordEnc : null,
      passphraseEnc: !isPassword && input.passphrase === undefined ? cfg.ssh.passphraseEnc : null,
      promptEveryTime: false,
    });
    return {
      password: isPassword ? input.sshPassword === undefined ? stored.password : input.sshPassword : null,
      passphrase: !isPassword ? input.passphrase === undefined ? stored.passphrase : input.passphrase : null,
    };
  }

  /**
   * 用新密钥的密文替换旧密文（safeStorage 密钥轮换时用）。
   *
   * 按密文匹配而非按连接 id：轮换回调手里只有密文串，没有连接上下文。
   * 同一密文出现在多条连接上（用户复制过配置）时一并替换，这是正确行为。
   *
   * @returns 替换了几处
   */
  async replaceCipher(oldCipherBase64: string, newCipherBase64: string): Promise<number> {
    if (!oldCipherBase64 || !newCipherBase64 || oldCipherBase64 === newCipherBase64) return 0;
    let hits = 0;
    let changed = false;

    for (const cfg of this.list) {
      if (cfg.passwordEnc === oldCipherBase64) {
        cfg.passwordEnc = newCipherBase64;
        hits++;
        changed = true;
      }
      if (cfg.ssh?.passphraseEnc === oldCipherBase64) {
        cfg.ssh.passphraseEnc = newCipherBase64;
        hits++;
        changed = true;
      }
      if (cfg.ssh?.passwordEnc === oldCipherBase64) {
        cfg.ssh.passwordEnc = newCipherBase64;
        hits++;
        changed = true;
      }
    }

    if (changed) this.writeToDisk();
    return hits;
  }

  /** 自检：当前落盘内容里有没有明文凭据（工程验收项，可直接跑） */
  auditPlaintext(): string[] {
    return scanForPlaintextSecrets(this.list);
  }
}

/**
 * 补默认值 —— 老版本文件缺字段时不能让 UI 崩。
 * 注意：这里只补结构，不补凭据（凭据缺失 = 需要重输，这是正确行为）。
 */
export function normalizeConfig(c: Partial<ConnectionConfig>): ConnectionConfig {
  const type = (Object.prototype.hasOwnProperty.call(c, 'type') ? c.type : 'mysql') as DbType;
  const base = defaultConnectionConfig({ type });
  // MongoDB 的配置仅保留结构化字段，原始 URI 和其他请求字段不会随表单落盘。
  const values = type === 'mongodb' ? Object.fromEntries(Object.entries(c).filter(([field]) => Object.hasOwn(base, field))) : c;
  const mongoSsl = type === 'mongodb' && c.ssl ? {
    enabled: c.ssl.enabled ?? base.ssl.enabled,
    rejectUnauthorized: c.ssl.rejectUnauthorized ?? base.ssl.rejectUnauthorized,
    caPath: c.ssl.caPath ?? null,
    certPath: c.ssl.certPath ?? null,
    keyPath: c.ssl.keyPath ?? null,
  } : null;
  return {
    ...base,
    ...values,
    id: c.id ?? base.id,
    name: c.name ?? base.name,
    type,
    postgres: type === 'postgresql' ? { ...base.postgres, ...c.postgres } : undefined,
    redisAuth: type === 'redis' ? c.redisAuth : undefined,
    redisDb: type !== 'redis' ? undefined : c.redisDb === undefined ? base.redisDb : c.redisDb,
    mongoAuth: type === 'mongodb' ? c.mongoAuth : undefined,
    mongoAuthSource: type === 'mongodb' ? c.mongoAuthSource : undefined,
    ...(type === 'postgresql' || type === 'redis' || type === 'mongodb' ? { readOnly: c.readOnly !== false } : {}),
    ssh: type === 'mongodb' ? { ...base.ssh, enabled: c.ssh?.enabled ?? false } : { ...base.ssh, ...(c.ssh ?? {}) },
    ssl: mongoSsl ?? { ...base.ssl, ...(c.ssl ?? {}) },
  } as ConnectionConfig;
}
