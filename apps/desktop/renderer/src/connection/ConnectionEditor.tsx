/**
 * 连接编辑器 —— 新建 / 编辑连接（PRD §6.1）
 *
 * 三条硬约束（改这个文件前先看清楚）：
 *  1. 🔴 **密码绝不落渲染层**。明文密码只在 `password` / `passphrase` 两个
 *     state 里存在一次，随 IPC 发出即弃。UI 上看到的密文字段已被主进程剥成
 *     占位串（有值只代表"已存过"，不代表内容），渲染层拿不到也不该拿到。
 *  2. 🔴 **校验必须用 core-connection 的 `validateConnectionConfig`**，
 *     不要自己写一遍。写两遍必然漂移：一处说"端口非法"，另一处放行了 70000，
 *     用户看到的是主进程抛错，而 UI 说一切正常。
 *  3. 🔴 **私钥只填路径，不读内容**。读文件与权限校验在主进程做
 *     （tunnel-manager），渲染层拿不到 fs。这里只需把路径传下去。
 *
 * 关于 lazy：这个组件体积不小（三个分区的表单），但用户不是每次启动都要改连接，
 * 所以它和 SQL 编辑器一样走 `lazy()` —— 不能进首屏 bundle（S2 硬约束）。
 *
 * 🔴 稳定性陷阱（2026-09-26 真机修复，别退回去）：
 *  `Field` **必须定义在模块层**。之前它定义在 ConnectionEditor 函数体内，
 *  每次按键都产生新的组件类型，React 会把整棵表单子树卸载重挂 ——
 *  后果一是输入法组合（IME）被打断，中文一个字都打不进去；
 *  二是 `autoFocus` 在每次重挂时重新抢焦点，光标永远飞回「连接名」。
 *  判定标准：组件体内不允许出现任何 `const Xxx: React.FC = ...`。
 *
 * 布局（2026-09-27 重排，对齐 TablePlus / Navicat 的表单分区）：
 *  字段按「关联性」分进 .ce-section 卡片 —— 连接信息 / 组织 / 连接选项，
 *  label 上置 + 两列栅格，替代之前 118px 左标签的散乱平铺。
 *  🔴 e2e 依赖 `.ce-tabs`、`.ce-field`（hasText 定位 + 内含 input）、
 *     `data-field` 属性 —— 这些类名与结构语义不能改。
 */

import { useCallback, useId, useMemo, useRef, useState } from 'react';
import {
  defaultConnectionConfig,
  validateConnectionConfig,
  hasBlockingError,
  checkPrivateKeyPermissions,
  DEFAULT_PORTS,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_MYSQL_CONNECT_TIMEOUT_MS,
  MAX_REDIS_DB_COUNT,
  COLOR_TAGS,
  SUPPORTED_TYPES,
  parseConnectionUrl,
  PG_SSL_MODES,
  type PgSslMode,
  type ConnectionConfig,
  type DbType,
  type ColorTag,
  type ValidationIssue,
} from '@dbstudio/core-connection';
import type { Credentials } from '../credentialPrompt';
import { duplicateSaveConfig, hasStoredSecret } from './duplicate';
import { ConnectionGroupField } from './ConnectionGroupField';
import { useEscapeClose } from '../ui/useEscapeClose';
import { useConfirm } from '../ui/ConfirmDialog';
import { resolveConnectionGroup, type ConnectionGroupSelection } from '../workspace/connectionGroups';
import { databaseAuthTargetChanged, sshAuthTargetChanged } from '../../../src/shared/connection-target';

export function connectTimeoutMs(value: string): number | undefined {
  if (!value) return undefined;
  // 先移动十进制小数点再转 Number，避免 1.001 * 1000 的二进制误差。
  const [seconds, exponent = '0'] = value.split(/[eE]/);
  const digits = seconds.replace('.', '');
  const shift = 3 + Number(exponent) - (seconds.split('.')[1]?.length ?? 0);
  // 毫秒以下有非零数字就交由表单拦截，不能通过舍入变成合法整数。
  if (shift < 0 && /[1-9]/.test(digits.slice(shift))) return NaN;
  return Number(`${digits}e${shift}`);
}

export interface ConnectionEditorProps {
  /** null = 新建；否则预填这条已有连接（创建副本时传的是源连接） */
  editing: ConnectionConfig | null;
  groupPaths: readonly string[];
  /**
   * 0.10.0 P2-08：欢迎页粘贴的连接 URL。只在新建时生效；
   * 解析失败按普通新建处理（欢迎页会先给原因，不让表单替它猜）。
   */
  initialUrl?: string | null;
  /**
   * P1-8 创建副本：源连接 id。非空 = 保存为**一条新连接**，且密文由主进程
   * 从源连接按字节复制。
   *
   * 🔴 不能用 `editing.id` 有没有值来区分「编辑」与「副本」：有 id 就是编辑，
   *    副本必须显式带这个标记，否则保存会覆盖原连接。
   */
  duplicateOf?: string | null;
  onCancel: () => void;
  /**
   * 保存。明文密码随这一次调用发给主进程，不入 UI 状态树的任何持久位置。
   * 返回保存后的配置（含主进程生成的 id）；返回 null 表示主进程拒绝
   * （如检测到明文泄漏），此时弹窗保持打开。
   */
  onSave: (input: {
    config: ConnectionConfig;
    password?: string | null;
    sshPassword?: string | null;
    passphrase?: string | null;
    promptEveryTime?: boolean;
    /** 创建副本：密文来源连接 id（真密文只在主进程里，渲染层无法代为提交） */
    copySecretsFrom?: string | null;
  }) => Promise<ConnectionConfig | null>;
  /** 测试连接。返回耗时 + 版本 + 原始错误文案 */
  onTest: (input: {
    config: ConnectionConfig;
    password?: string | null;
    sshPassword?: string | null;
    passphrase?: string | null;
  }) => Promise<{ ok: boolean; serverVersion: string | null; elapsedMs: number; message: string | null; code?: string }>;
  /** 弹私钥匙文件的绝对路径（走主进程 dialog，渲染层无 fs） */
  onPickKeyFile: () => Promise<string | null>;
  /** 保存并连接（TablePlus 式保存即连）：保存成功后由宿主发起握手 */
  onConnect?: (cfg: ConnectionConfig, input: Credentials) => void;
}

type Tab = 'basic' | 'ssh' | 'ssl';

const TAB_LABELS: Record<Tab, string> = {
  basic: '常规',
  ssh: 'SSH 隧道',
  ssl: 'SSL/TLS',
};

const TYPE_LABELS: Record<DbType, string> = {
  mysql: 'MySQL',
  postgresql: 'PostgreSQL',
  redis: 'Redis',
  mongodb: 'MongoDB',
};

const PG_SSL_LABELS: Record<PgSslMode, string> = {
  'verify-full': '校验证书和主机名（verify-full）',
  'verify-ca': '校验证书（verify-ca）',
  require: '仅加密（require）',
  disable: '关闭（disable）',
};

const COLOR_LABELS: Record<ColorTag, string> = {
  red: '红（生产）',
  orange: '橙',
  yellow: '黄',
  green: '绿',
  blue: '蓝',
  purple: '紫',
  gray: '灰',
  brown: '棕',
};

/** 是否有已保存的密文 —— 判据在 ./duplicate（'' 占位符 = 已存过，单测钉住） */

/**
 * 表单字段壳 —— 模块层组件，身份稳定，重渲染不会重挂输入框。
 * 校验结论由调用方以 `issues` 传入，组件内按 `field` 自查。
 * 🔴 内联错误在修改字段后显示：打开即满屏红字既吵又挤占分区卡片
 * （视觉验收两轮抓到），保存禁用逻辑不受影响。
 */
const Field: React.FC<{
  label: string;
  field: string;
  issues: ValidationIssue[];
  hint?: string;
  className?: string;
  showIssues: boolean;
  required?: boolean;
  children: React.ReactNode;
}> = ({ label, field, issues, hint, className, showIssues, required, children }) => {
  const issue = showIssues ? issues.find((i) => i.field === field && i.level === 'error') : undefined;
  return (
    <label className={`ce-field${className ? ` ${className}` : ''}`} data-field={field}>
      <span className="ce-label">{label}{required && <span className="ce-required" aria-hidden="true">*</span>}</span>
      <div className="ce-input">{children}</div>
      {issue ? <span className={`ce-msg ${issue.level}`}>{issue.message}</span> : hint ? <span className="ce-hint">{hint}</span> : null}
    </label>
  );
};

interface CheckProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  children: string;
  prominent?: boolean;
  disabledReason?: string;
}

function Check({ checked, onChange, children, prominent, disabledReason }: CheckProps) {
  const id = useId();
  return <label className={prominent ? 'ce-check prominent' : 'ce-check'}>
    <input type="checkbox" checked={checked} disabled={!!disabledReason} aria-describedby={disabledReason ? id : undefined}
      onChange={(event) => onChange(event.target.checked)} />
    <span>{children}{disabledReason && <span id={id} className="ce-hint">{disabledReason}</span>}</span>
  </label>;
}

export function ConnectionEditor({
  editing,
  groupPaths,
  initialUrl,
  duplicateOf,
  onCancel,
  onSave,
  onTest,
  onPickKeyFile,
  onConnect,
}: ConnectionEditorProps) {
  const isNew = editing === null;
  /** 创建副本：有源就有标记，两者同生同灭（App 用同一个 state 传下来） */
  const isDuplicate = !isNew && typeof duplicateOf === 'string' && duplicateOf.length > 0;
  /** 欢迎页粘贴的 URL 只在新建时当种子；密码只进本次表单内存 */
  const seed = !isNew || !initialUrl ? null : parseConnectionUrl(initialUrl);

  const [form, setForm] = useState<ConnectionConfig>(() => {
    let base = editing ?? defaultConnectionConfig();
    if (!editing && seed) {
      base = defaultConnectionConfig({
        type: seed.type,
        name: seed.database ?? seed.host,
        host: seed.host,
        port: seed.port,
        user: seed.user,
        defaultDatabase: seed.database,
        ...(seed.type === 'postgresql' ? { postgres: seed.postgres } : {}),
        ...(seed.type === 'redis' ? { redisDb: seed.redisDb, redisAuth: seed.redisAuth === 'none' ? undefined : seed.redisAuth } : {}),
        ...(seed.type === 'mongodb' ? { mongoAuth: seed.mongoAuth === 'none' ? undefined : seed.mongoAuth, mongoAuthSource: seed.mongoAuthSource } : {}),
      });
      if (seed.type === 'redis' || seed.type === 'mongodb') base.ssl.enabled = seed.sslEnabled;
    }
    /**
     * 编辑时把凭据字段归一成 `string | null`，但**必须保留 '' 这个区分**：
     * 主进程剥密文时，`''` = "存过"，`null` = "没有"。
     *
     * 🔴 早先这里写成 `base.passwordEnc ? base.passwordEnc : null`，'' 被吞成 null ——
     *    于是编辑既有连接时：密码框没有「已保存」占位、校验认为没密码、
     *    保存按钮直接禁用，用户被迫重输一遍谁也记不住的密码。
     *    判据见 ./duplicate 的 hasStoredSecret（单测钉住）。
     */
    const keep = (v: string | null | undefined): string | null => (typeof v === 'string' ? v : null);
    return {
      ...base,
      readOnly: isDuplicate && base.type !== 'mysql' ? true : base.readOnly,
      passwordEnc: keep(base.passwordEnc),
      ssh: {
        ...base.ssh,
        passwordEnc: keep(base.ssh?.passwordEnc),
        passphraseEnc: keep(base.ssh?.passphraseEnc),
      },
    };
  });

  /** 明文密码。只在内存里活到保存/测试那一刻 */
  const [password, setPassword] = useState(seed?.password ?? '');
  const [passwordCleared, setPasswordCleared] = useState(false);
  const [sshPassword, setSshPassword] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [groupSelection, setGroupSelection] = useState<ConnectionGroupSelection>({ kind: 'existing', path: editing?.group ?? '' });
  const group = resolveConnectionGroup(groupSelection);

  const [showPassword, setShowPassword] = useState(false);
  const secretType = showPassword ? 'text' : 'password';
  const toggleLabel = showPassword ? '隐藏' : '显示';
  const [tab, setTab] = useState<Tab>('basic');
  const [showAdvanced, setShowAdvanced] = useState(() =>
    Boolean(form.colorTag || form.note || form.mysqlConnectTimeoutMs || form.idleTimeoutMs !== DEFAULT_IDLE_TIMEOUT_MS));
  const [seconds, setSeconds] = useState(form.mysqlConnectTimeoutMs == null ? '' : String(form.mysqlConnectTimeoutMs / 1000));
  const [minutes, setMinutes] = useState(String(form.idleTimeoutMs / 60000));
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const testRevision = useRef(0);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    text: string;
    code?: string;
  } | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  /** 用户是否动过表单 —— 决定蒙层点击关闭时要不要确认（防误点丢数据） */
  const [touched, setTouched] = useState(false);
  const [showIssues, setShowIssues] = useState(false);
  const invalidateTest = useCallback(() => {
    testRevision.current++;
    setTestResult(null);
    setTesting(false);
  }, []);
  const editSecret = (setter: (text: string) => void, text: string) => {
    setter(text);
    setTouched(true);
    setShowIssues(true);
    invalidateTest();
  };

  const updateForm = useCallback((next: ConnectionConfig, showValidation = true) => {
    if (databaseAuthTargetChanged(form, next)) {
      if (password) setPasswordCleared(true);
      setPassword('');
    }
    if (sshAuthTargetChanged(form, next)) {
      setSshPassword('');
      setPassphrase('');
    }
    setForm(next);
    invalidateTest();
    setTouched(true);
    setShowIssues(showValidation);
  }, [form, password, invalidateTest]);

  const patch = (next: Partial<ConnectionConfig>, showValidation?: boolean) => updateForm({ ...form, ...next }, showValidation);
  const isPostgres = form.type === 'postgresql';
  const isRedis = form.type === 'redis';
  const isMongo = form.type === 'mongodb';
  const nonSql = isRedis || isMongo;
  const authField = isMongo ? 'mongoAuth' : 'redisAuth';
  const authMode = form[authField];
  const hasPassword = !nonSql || (authMode !== undefined && authMode !== 'none');
  const pgMode = form.postgres?.sslMode ?? 'verify-full';
  const sslEnabled = isPostgres ? pgMode !== 'disable' : form.ssl.enabled;
  const patchPgMode = (sslMode: PgSslMode) => patch({
    postgres: { ...form.postgres, sslMode },
    ssl: { ...form.ssl, enabled: sslMode !== 'disable', rejectUnauthorized: sslMode !== 'require' },
  }, showIssues);

  /**
   * 切换数据库类型：端口还是旧类型的默认值时跟随切换（TablePlus/Navicat 惯例），
   * 用户已改过端口则不动 —— 不覆盖手工输入。
   */
  const patchType = (type: DbType) => {
    setSeconds('');
    const defaults = defaultConnectionConfig({ type });
    patch({
      type, port: form.port === DEFAULT_PORTS[form.type] ? DEFAULT_PORTS[type] : form.port,
      mysqlConnectTimeoutMs: undefined, readOnly: defaults.readOnly, ssl: defaults.ssl, postgres: defaults.postgres,
      redisDb: defaults.redisDb, redisDbCount: undefined, redisAuth: type === 'redis' && isNew && !seed ? 'password' : defaults.redisAuth,
      mongoAuth: defaults.mongoAuth, mongoAuthSource: defaults.mongoAuthSource,
      ...(nonSql || type === 'redis' || type === 'mongodb' ? { user: '', defaultDatabase: null, ssh: defaults.ssh, promptEveryTime: false } : {}),
    }, false);
  };
  const patchSsh = useCallback((next: Partial<ConnectionConfig['ssh']>) => updateForm({ ...form, ssh: { ...form.ssh, ...next } }),
    [form, updateForm]);
  const patchSsl = (next: Partial<ConnectionConfig['ssl']>, showValidation?: boolean) =>
    patch({ ssl: { ...form.ssl, ...next } }, showValidation);

  // ---------- 校验 ----------

  /**
   * 校验要看【凭据是否可用】，而不是看配置里的密文串本身 ——
   * 于是这里用"已存密文 / 本次输入"合成一个影子配置再交给校验器，
   * 否则新建连接会因为"还没有密文"而永远报"未保存密码"。
   */
  const dbTargetChanged = !!editing && databaseAuthTargetChanged(editing, form);
  const sshTargetChanged = !!editing && sshAuthTargetChanged(editing, form);
  const storedPassword = !dbTargetChanged && hasStoredSecret(form.passwordEnc);
  const storedSshPassword = !sshTargetChanged && hasStoredSecret(form.ssh.passwordEnc);
  const storedPassphrase = !sshTargetChanged && hasStoredSecret(form.ssh.passphraseEnc);
  const effective: ConnectionConfig = useMemo(() => {
    return {
      ...form,
      passwordEnc: hasPassword && (storedPassword || password) ? 'CIPHER' : null,
      promptEveryTime: hasPassword && (form.promptEveryTime || (dbTargetChanged && !password)),
      ssh: {
        ...form.ssh,
        passwordEnc: storedSshPassword || sshPassword ? 'CIPHER' : null,
        passphraseEnc: storedPassphrase || passphrase ? 'CIPHER' : null,
        promptEveryTime: form.ssh.promptEveryTime || (sshTargetChanged && form.ssh.authType === 'password' && !sshPassword),
      },
    };
  }, [form, password, sshPassword, passphrase, hasPassword, storedPassword, storedSshPassword, storedPassphrase, dbTargetChanged, sshTargetChanged]);

  const issues = useMemo(() => validateConnectionConfig(effective), [effective]);
  const blocking = hasBlockingError(issues);
  const passwordRequired = !storedPassword && !form.promptEveryTime && !dbTargetChanged;
  const sshPasswordRequired = !storedSshPassword && !form.ssh.promptEveryTime && !sshTargetChanged;

  const missingLabels: Record<string, string | false> = {
    name: !form.name.trim() && '连接名',
    host: !form.host.trim() && '主机',
    user: !form.user.trim() && '用户名',
    password: hasPassword && passwordRequired && !password && '密码',
    [authField]: !authMode && '认证方式',
  };
  const missing = new Set<string>();
  const errorList = issues.filter(({ field, level }) => {
    if (level !== 'error') return false;
    const label = missingLabels[field];
    // 密码为空时仍需保留同字段下的凭据异常。
    if (!label || field === 'password' && missing.has(label)) return true;
    missing.add(label);
    return false;
  });
  const tlsField = nonSql ? 'ssl.enabled' : 'postgres.sslMode';
  const warnList = issues.filter((i) => i.level === 'warning');
  const tlsWarning = warnList.find((i) => i.field === tlsField)?.message;
  const incompleteClientPair = nonSql && Boolean(form.ssl.certPath) !== Boolean(form.ssl.keyPath);

  // ---------- 动作 ----------

  const onPickKey = useCallback(async () => {
    const p = await onPickKeyFile();
    if (p) patchSsh({ privateKeyPath: p });
  }, [onPickKeyFile, patchSsh]);

  const secretInput = useMemo(
    () => ({
      password: password === '' ? undefined : password,
      sshPassword: sshPassword === '' ? undefined : sshPassword,
      passphrase: passphrase === '' ? undefined : passphrase,
    }),
    [password, sshPassword, passphrase],
  );

  const doTest = useCallback(async () => {
    const revision = ++testRevision.current;
    setTesting(true);
    setTestResult(null);
    try {
      const r = await onTest({
        /**
         * 带上 form.id 是有意的：用户没重输密码时（密文读不回来），
         * 主进程按这个 id 查询旧配置，只在认证目标一致时沿用已存凭据。
         */
        config: { ...form, id: form.id || 'unsaved' },
        ...secretInput,
      });
      if (testRevision.current !== revision) return;
      // 展示主进程脱敏后的连接阶段、耗时和错误码。
      setTestResult({
        ok: r.ok,
        code: r.ok ? undefined : r.code,
        text: r.ok
          ? `连接成功：${r.serverVersion ?? ''}（${r.elapsedMs}ms）`
          : `连接失败：${r.message ?? '未知错误'}`,
      });
    } catch (e) {
      if (testRevision.current === revision) {
        setTestResult({ ok: false, text: `连接失败：${e instanceof Error ? e.message : String(e)}` });
      }
    } finally {
      if (testRevision.current === revision) setTesting(false);
    }
  }, [onTest, form, secretInput]);

  /**
   * 关闭。表单被动过且不是刚保存成功的路径（busy 后的自动关闭）时，
   * 蒙层/取消都可能丢用户填的一堆东西 —— 先确认再关。
   * 保存成功走 doSave 里的 onCancel（此时表单已落盘），不经过这里。
   */
  const { confirm, dialog: confirmDialog } = useConfirm();

  const requestClose = useCallback(async () => {
    if (busy) return;
    if (touched) {
      // 0.11.0 FX-03：原生 window.confirm → 项目对话框。
      // 调用点不会并发（一次关闭请求只问一次），满足 useConfirm 的单槽位前提。
      const ok = await confirm({
        title: '放弃未保存的修改',
        message: '表单有未保存的修改，确定关闭吗？\n关闭后这些修改会丢失。',
        confirmLabel: '放弃修改',
        danger: true,
      });
      if (!ok) return;
    }
    onCancel();
  }, [busy, touched, onCancel, confirm]);

  // Esc 关闭退路：与遮罩点击 /「取消」按钮共用 requestClose，未保存确认守卫原样继承。
  useEscapeClose(requestClose, true, ':has(> .connection-editor)');

  const doSave = useCallback(
    async (connectAfterSave = false) => {
      if (blocking || group === undefined) return;
      setBusy(true);
      setSubmitError(null);
      try {
        const config = { ...form, group };
        const saved = await onSave({
          // 副本：清 id（走新建）+ 清密文占位（'' 不是密文），真密文由主进程复制
          config: isDuplicate ? duplicateSaveConfig(config) : config,
          ...secretInput,
          promptEveryTime: form.promptEveryTime,
          copySecretsFrom: isDuplicate ? duplicateOf : null,
        });
        if (saved) {
          // 加密降级也沿用刚输入的值，仅传给本次握手。
          if (connectAfterSave && onConnect) {
            const manual = (secretInput.password && !form.promptEveryTime && saved.promptEveryTime) ||
              ((secretInput.sshPassword || secretInput.passphrase) && saved.ssh.enabled && saved.ssh.promptEveryTime);
            if (!manual || await confirm({
              title: '凭据未保存', message: '系统加密不可用。下次需手动输入，是否使用刚输入的凭据连接？',
              confirmLabel: '继续连接',
            })) onConnect(saved, secretInput);
          }
          onCancel();
        }
      } catch (e) {
        // 保存失败必须留在弹窗里 —— 关掉就把用户填的一堆东西丢了
        setSubmitError(e instanceof Error ? e.message : String(e));
      } finally {
        setBusy(false);
      }
    },
    [blocking, group, onSave, form, secretInput, onConnect, onCancel, isDuplicate, duplicateOf, confirm],
  );

  // ---------- 渲染辅助 ----------

  const keyPermWarn = useMemo(() => {
    if (!form.ssh.enabled || form.ssh.authType !== 'privateKey' || !form.ssh.privateKeyPath) return null;
    // 渲染层拿不到文件 mode（沙箱无 fs），这里只负责把"权限要求"讲清楚，
    // 真正的判定在主进程 tunnel-manager（会拒绝并给 chmod 命令）
    return `私钥文件 ${form.ssh.privateKeyPath} 的权限须为 0600。`;
  }, [form.ssh]);

  const localTlsHint = sslEnabled && !form.ssh.enabled && ['localhost', '127.0.0.1', '::1'].includes(form.host.trim().toLowerCase())
    ? '本地 Docker 未启用 TLS 时可关闭。' : undefined;
  const tlsControl = isPostgres || nonSql ? (
    <Field label="传输加密" field={tlsField} issues={errorList} showIssues={showIssues} hint={localTlsHint}>
      {isPostgres ? (
        <select value={pgMode} onChange={(e) => patchPgMode(e.target.value as PgSslMode)}>
          {PG_SSL_MODES.map((mode) => <option key={mode} value={mode}>{PG_SSL_LABELS[mode]}</option>)}
        </select>
      ) : (
        <select value={String(sslEnabled)} onChange={(e) => patchSsl({ enabled: e.target.value === 'true' }, showIssues)}>
          <option value="true">开启 TLS（校验证书和主机名）</option>
          <option value="false">关闭 TLS（明文）</option>
        </select>
      )}
    </Field>
  ) : null;

  const databaseField = isRedis ? (
    <Field label="默认 DB 编号" field="redisDb" issues={errorList} showIssues={showIssues}>
      <input type="number" min={0} step={1} value={form.redisDb ?? 0}
        onChange={(e) => patch({ redisDb: Number(e.target.value) })} />
    </Field>
  ) : (
    <Field label={isMongo ? '默认浏览库' : '默认数据库'} field="defaultDatabase" issues={errorList} showIssues={showIssues}
      hint={isPostgres ? '留空以用户名为库名，可填有权限的库（如 postgres）。' : '留空则连接后展示全部库'}
      className={isPostgres || isMongo && hasPassword ? undefined : 'span-2'}>
      <input
        value={form.defaultDatabase ?? ''}
        onChange={(e) => patch({ defaultDatabase: e.target.value || null })}
      />
    </Field>
  );

  return (
    <div className="modal-mask" onClick={requestClose}>
      <div className="modal connection-editor" onClick={(e) => e.stopPropagation()}>
        <header>{isNew ? '新建连接' : isDuplicate ? `创建副本 — ${form.name}` : `编辑连接 — ${form.name}`}</header>

        <div className="ce-tabs">
          {(['basic', 'ssh', 'ssl'] as Tab[]).filter((t) => t !== 'ssh' || !nonSql).map((t) => (
            <button key={t} className={tab === t ? 'active' : ''} onClick={() => setTab(t)}>
              {TAB_LABELS[t]}
              {t === 'ssh' && form.ssh.enabled ? <span className="ce-dot" title="已启用隧道" /> : null}
              {t === 'ssl' && sslEnabled ? <span className="ce-dot" title="已启用 SSL" /> : null}
            </button>
          ))}
          <span className="ce-required-key"><span className="ce-required" aria-hidden="true">*</span> 必填</span>
        </div>

        <div className="body">
          {isDuplicate ? (
            <div className="ce-note" data-testid="ce-duplicate-note">
              正在复制「{editing?.name}」。数据库认证目标相同时，可沿用原连接已保存的密码。
            </div>
          ) : null}
          {(dbTargetChanged && hasPassword) || (sshTargetChanged && form.ssh.enabled) ? (
            <div className="ce-note">
              {dbTargetChanged && hasPassword ? '认证目标已变更。密码留空时连接前询问。' : ''}
              {sshTargetChanged && form.ssh.enabled ? ' SSH 认证目标已变更，请重新填写凭据。' : ''}
            </div>
          ) : null}
          {tab !== 'ssh' && tlsWarning && <div className="ce-note warn">{tlsWarning}</div>}
          {tab === 'basic' ? (
            <>
              <section className="ce-section">
                <div className="ce-section-title">连接信息</div>
                <div className="ce-grid">
                  <Field label="连接名" field="name" issues={errorList} showIssues={showIssues} required>
                    <input
                      value={form.name}
                      onChange={(e) => patch({ name: e.target.value })}
                      placeholder="如：生产-订单库"
                      aria-required="true"
                      autoFocus
                    />
                  </Field>
                  <ConnectionGroupField paths={groupPaths} selection={groupSelection} onChange={(selection) => {
                    setGroupSelection(selection);
                    setTouched(true);
                  }} />
                </div>
                <div className="ce-grid cols-3">
                  <Field label="数据库类型" field="type" issues={errorList} showIssues={showIssues} required>
                    <select value={form.type} aria-required="true" onChange={(e) => patchType(e.target.value as DbType)}>
                      {(Object.keys(TYPE_LABELS) as DbType[]).map((t) => (
                        <option key={t} value={t} disabled={!SUPPORTED_TYPES.has(t)}>
                          {TYPE_LABELS[t]}
                          {SUPPORTED_TYPES.has(t) ? '' : '（即将支持）'}
                        </option>
                      ))}
                    </select>
                  </Field>
                  <Field label="主机" field="host" issues={errorList} showIssues={showIssues} required>
                    <input value={form.host} aria-required="true" onChange={(e) => patch({ host: e.target.value })} placeholder="127.0.0.1" />
                  </Field>
                  <Field label="端口" field="port" issues={errorList} showIssues={showIssues} required>
                    <input
                      type="number"
                      aria-required="true"
                      value={form.port}
                      onChange={(e) => patch({ port: Number(e.target.value) })}
                    />
                  </Field>
                </div>
                <div className="ce-grid">
                  {nonSql && <Field label="认证方式" field={authField} issues={errorList} showIssues={showIssues} required
                    hint={isRedis && authMode === 'password' ? '使用 default 用户，无需填写 root。' : undefined}>
                    <select value={authMode ?? ''} aria-required="true" onChange={(e) => patch({ [authField]: e.target.value,
                      user: '', mongoAuthSource: undefined, promptEveryTime: false,
                      ...(e.target.value === 'none' ? { passwordEnc: null } : {}) }, false)}>
                      <option value="" disabled>请选择认证方式</option>
                      <option value="none">无认证</option>
                      <option value="password">{isMongo ? '用户名与密码' : '仅密码'}</option>
                      {isRedis && <option value="acl">ACL 用户名与密码</option>}
                    </select>
                  </Field>}
                  {(!nonSql || isRedis && authMode === 'acl' || isMongo && hasPassword) && <Field label="用户名" field="user"
                    issues={errorList} showIssues={showIssues} required hint={isRedis ? '填写服务端实际配置的 ACL 用户。' : undefined}>
                    <input value={form.user} aria-required="true" onChange={(e) => patch({ user: e.target.value })} />
                  </Field>}
                  {isPostgres && databaseField}
                  {tlsControl}
                  {hasPassword && <Field label="密码" field="password" issues={errorList} showIssues={showIssues} required={passwordRequired}>
                    <div className="ce-secret">
                      <input
                        type={secretType}
                        value={password}
                        aria-required={passwordRequired || undefined}
                        onChange={(e) => {
                          setPasswordCleared(false);
                          editSecret(setPassword, e.target.value);
                        }}
                        placeholder={storedPassword ? '已保存，留空表示不修改' : passwordCleared ? '认证目标已更改，请重新输入' : ''}
                      />
                      <button type="button" onClick={() => setShowPassword((v) => !v)} title={toggleLabel}>
                        {toggleLabel}
                      </button>
                    </div>
                  </Field>}
                  {!isPostgres && databaseField}
                  {isRedis && <Field label="逻辑库总数" field="redisDbCount" issues={errorList} showIssues={showIssues}
                    hint={`无法自动读取时，可手填 1 至 ${MAX_REDIS_DB_COUNT}，仅影响目录显示。`}>
                    <input type="number" min={1} max={MAX_REDIS_DB_COUNT} step={1} placeholder="自动读取"
                      value={form.redisDbCount ?? ''}
                      onChange={(e) => patch({ redisDbCount: e.target.value === '' ? undefined : e.target.valueAsNumber })} />
                  </Field>}
                  {isMongo && hasPassword && <Field label="认证数据库" field="mongoAuthSource" issues={errorList} showIssues={showIssues}>
                    <input value={form.mongoAuthSource ?? ''} placeholder={form.defaultDatabase || 'admin'}
                      onChange={(e) => patch({ mongoAuthSource: e.target.value || undefined })} />
                  </Field>}
                  {isPostgres ? <Field label="默认 schema" field="postgres.schema" issues={errorList} showIssues={showIssues}>
                    <input value={form.postgres?.schema ?? ''}
                      onChange={(e) => patch({ postgres: { ...form.postgres, schema: e.target.value || undefined } })} />
                  </Field> : null}
                </div>
              </section>

              <section className="ce-section">
                <div className="ce-section-title">连接选项</div>
                <div className="ce-grid">
                  <Check checked={form.readOnly} onChange={(readOnly) => patch({ readOnly })}
                    disabledReason={isDuplicate && nonSql ? '创建副本时强制只读。保存后可在连接设置中调整。' : undefined}>
                    只读模式，禁止写入
                  </Check>
                  {hasPassword && <Check checked={form.promptEveryTime} onChange={(promptEveryTime) => patch({ promptEveryTime })}>每次连接手动输入密码（不落盘）</Check>}
                </div>
                <details className="ce-advanced" open={showAdvanced} onToggle={(e) => setShowAdvanced(e.currentTarget.open)}>
                  <summary className="ce-section-title">组织与超时</summary>
                  <div className="ce-grid">
                    <Field label="颜色标签" field="colorTag" issues={errorList} showIssues={showIssues}>
                      <select value={form.colorTag ?? ''} onChange={(e) => patch({ colorTag: (e.target.value || null) as ColorTag | null })}>
                        <option value="">无</option>
                        {COLOR_TAGS.map((c) => <option key={c} value={c}>{COLOR_LABELS[c]}</option>)}
                      </select>
                    </Field>
                    <Field label="备注" field="note" issues={errorList} showIssues={showIssues}>
                      <input value={form.note ?? ''} onChange={(e) => patch({ note: e.target.value || null })} />
                    </Field>
                    {form.type === 'mysql' && <Field label="建连超时（秒）" field="mysqlConnectTimeoutMs" issues={errorList} showIssues={showIssues}
                      hint="业务和管理连接分别计时。留空使用默认值。">
                      <input type="number" min="0.001" step="0.001" placeholder={String(DEFAULT_MYSQL_CONNECT_TIMEOUT_MS / 1000)}
                        value={seconds} onChange={({ target }) => {
                          setSeconds(target.value);
                          patch({ mysqlConnectTimeoutMs: target.validity.badInput ? NaN : connectTimeoutMs(target.value) });
                        }} />
                    </Field>}
                    <Field label="空闲超时（分钟）" field="idleTimeoutMs" issues={errorList} showIssues={showIssues}
                      hint={`默认 ${DEFAULT_IDLE_TIMEOUT_MS / 60000} 分钟，0 表示保持连接。`}>
                      <input type="number" min={0} step="any" value={minutes} placeholder={String(DEFAULT_IDLE_TIMEOUT_MS / 60000)}
                        onChange={({ target }) => {
                          setMinutes(target.value);
                          patch({ idleTimeoutMs: target.value || target.validity.badInput ? target.valueAsNumber * 60000 : DEFAULT_IDLE_TIMEOUT_MS });
                        }} />
                      {form.idleTimeoutMs === 0 && <span className="ce-hint ce-hint-warn">持续占用服务端连接名额。</span>}
                    </Field>
                  </div>
                </details>
              </section>
            </>
          ) : null}

          {tab === 'ssh' ? (
            <>
              <Check prominent checked={form.ssh.enabled} onChange={(enabled) => patchSsh({ enabled })}>通过 SSH 隧道连接（跳板机）</Check>

              {form.ssh.enabled ? (
                <>
                  <section className="ce-section">
                    <div className="ce-section-title">SSH 服务器</div>
                    <div className="ce-grid">
                      <Field label="SSH 主机" field="ssh.host" issues={errorList} showIssues={showIssues} required className="span-2">
                        <input value={form.ssh.host} aria-required="true" onChange={(e) => patchSsh({ host: e.target.value })} placeholder="jump.example.com" />
                      </Field>
                      <Field label="SSH 端口" field="ssh.port" issues={errorList} showIssues={showIssues} required>
                        <input
                          type="number"
                          aria-required="true"
                          value={form.ssh.port}
                          onChange={(e) => patchSsh({ port: Number(e.target.value) })}
                        />
                      </Field>
                      <Field label="SSH 用户" field="ssh.user" issues={errorList} showIssues={showIssues} required>
                        <input value={form.ssh.user} aria-required="true" onChange={(e) => patchSsh({ user: e.target.value })} />
                      </Field>
                    </div>
                  </section>

                  <section className="ce-section">
                    <div className="ce-section-title">认证</div>
                    <div className="ce-grid">
                      <Field label="认证方式" field="ssh.authType" issues={errorList} showIssues={showIssues} required className="span-2">
                        <select
                          value={form.ssh.authType}
                          aria-required="true"
                          onChange={(e) => patchSsh({ authType: e.target.value as 'password' | 'privateKey' })}
                        >
                          <option value="privateKey">私钥文件</option>
                          <option value="password">密码</option>
                        </select>
                      </Field>

                      {form.ssh.authType === 'privateKey' ? (
                        <>
                          <Field label="私钥文件路径" field="ssh.privateKeyPath" issues={errorList} showIssues={showIssues}
                            required hint={keyPermWarn ?? undefined} className="span-2">
                            <div className="ce-secret">
                              <input value={form.ssh.privateKeyPath ?? ''} aria-required="true" readOnly placeholder="未选择" />
                              <button type="button" onClick={() => void onPickKey()}>
                                选择…
                              </button>
                            </div>
                          </Field>
                          <Field label="私钥口令（passphrase）" field="ssh.passphraseEnc" issues={errorList} showIssues={showIssues} hint="无口令的私钥可留空" className="span-2">
                            <input
                              type={secretType}
                              value={passphrase}
                              onChange={(e) => editSecret(setPassphrase, e.target.value)}
                              placeholder={storedPassphrase ? '已保存，留空表示不修改' : ''}
                            />
                          </Field>
                        </>
                      ) : (
                        <Field label="SSH 密码" field="ssh.passwordEnc" issues={errorList} showIssues={showIssues}
                          required={sshPasswordRequired} className="span-2">
                          <div className="ce-secret">
                            <input
                              type={secretType}
                              value={sshPassword}
                              aria-required={sshPasswordRequired || undefined}
                              onChange={(e) => editSecret(setSshPassword, e.target.value)}
                              placeholder={storedSshPassword ? '已保存，留空表示不修改' : effective.ssh.promptEveryTime ? '连接时输入' : ''}
                            />
                            <button type="button" onClick={() => setShowPassword((v) => !v)}>
                              {toggleLabel}
                            </button>
                          </div>
                        </Field>
                      )}
                    </div>
                  </section>

                  <div className="ce-note">
                    转发到连接主机和端口，10 秒超时，断开时释放。
                  </div>
                </>
              ) : (
                <div className="ce-note">未启用隧道，直接连接数据库。</div>
              )}
            </>
          ) : null}

          {tab === 'ssl' ? (
            <>
              {tlsControl ? <div className="ce-grid">{tlsControl}</div>
                : <Check prominent checked={form.ssl.enabled} onChange={(enabled) => patchSsl({ enabled }, showIssues)}>启用 SSL/TLS</Check>}

              {sslEnabled || incompleteClientPair ? (
                <section className="ce-section">
                  <div className="ce-section-title">证书</div>
                  <div className="ce-grid">
                    {([
                      ['caPath', 'CA 证书', 'ca'], ['certPath', '客户端证书', 'client-cert'], ['keyPath', '客户端密钥', 'client-key'],
                    ] as const).map(([field, label, file]) => {
                      const required = nonSql && Boolean(field === 'certPath' ? form.ssl.keyPath : field === 'keyPath' && form.ssl.certPath);
                      return <Field key={field} label={label} field={`ssl.${field}`} issues={errorList}
                        showIssues={showIssues} required={required} className={field === 'caPath' ? 'span-2' : undefined}>
                        <input value={form.ssl[field] ?? ''} aria-required={required || undefined}
                          onChange={(e) => patchSsl({ [field]: e.target.value || null })} placeholder={`/path/to/${file}.pem`} />
                      </Field>;
                    })}
                  </div>
                  {!isPostgres && !nonSql && <Check checked={form.ssl.rejectUnauthorized}
                    onChange={(rejectUnauthorized) => patchSsl({ rejectUnauthorized })}>校验证书（关闭后连接不安全）</Check>}
                  {!isPostgres && !nonSql && !form.ssl.rejectUnauthorized ? (
                    <div className="ce-note warn">
                      证书校验关闭后可被中间人攻击，仅用于测试。
                    </div>
                  ) : null}
                </section>
              ) : null}
            </>
          ) : null}
        </div>

        {showIssues && missing.size > 0 && <div className="ce-issues ce-missing">还需填写 {[...missing].join('、')}</div>}
        {showIssues && ([['error', errorList], ['warning', warnList.filter((i) => i.field !== tlsField)]] as const).map(([level, list]) => list.length ? (
          <div key={level} className={`ce-issues ce-msg ${level}`}>{list.map((issue) => <div key={issue.field}>· {issue.message}</div>)}</div>
        ) : null)}
        {submitError ? <div className="ce-issues ce-msg error">保存失败：{submitError}</div> : null}
        {testResult ? (
          <div className={`ce-issues ce-msg ${testResult.ok ? 'ok' : 'error'}`}>
            {testResult.text}{testResult.code && <small className="ce-test-code">{testResult.code}</small>}
          </div>
        ) : null}

        <footer>
          <button onClick={() => void doTest()} disabled={busy || testing || blocking}>
            {testing ? '测试中…' : '测试连接'}
          </button>
          <span className="spacer" />
          <button onClick={requestClose} disabled={busy || testing}>
            取消
          </button>
          <button className={onConnect ? undefined : 'primary'} onClick={() => void doSave()} disabled={busy || testing || blocking || group === undefined}>保存</button>
          {onConnect && <button className="primary" onClick={() => void doSave(true)} disabled={busy || testing || blocking || group === undefined} title="保存后立即建立连接">保存并连接</button>}
        </footer>
      </div>
      {confirmDialog}
    </div>
  );
}

/** 导出给外部做默认端口提示用 */
export { DEFAULT_PORTS, TYPE_LABELS, checkPrivateKeyPermissions };
