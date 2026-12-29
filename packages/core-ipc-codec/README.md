# core-ipc-codec — 列式 IPC 编解码

依据：TECH-REVIEW §2.2（P4）；论证经 Spike S5 实测**修正**。

## 为什么列式 —— 理由必须写对

S5 实测：在 PRD 规模（LIMIT 3000）下，列式
- **体积并不更小**（0.477 vs 0.443 MB）
- **编码反而比 JSON 慢 3~5 倍**（4.15 vs 0.70 ms）

所以**不要拿"省体积/省编码时间"当理由**。真正的价值是：

| 场景 | 列式（只解可视区） | JSON（全量解析） |
|---|---|---|
| 3 千行首屏 | 0.092 ms | — |
| 3 万行首屏 | 0.102 ms | — |
| 10 万行首屏 | **0.149 ms** | 全量物化 46.7 ms |

（真库实测，1000 万行 fixture。**耗时几乎恒定，与结果集大小无关**）

加上：渲染端内存有界（TypedArray 而非几十万 JS 对象）、大结果集可扩展。

## 核心 API 是"按需解码"，不是"全量解码"

```ts
const reader = new ColumnarReader(payload);
reader.decodeRowRange(scrollTop, scrollTop + visibleRows);  // 网格滚动只调这个
reader.decodeAll();                                          // 导出才用，会物化全量
```

`ColumnarReader.stats.cellsDecoded` 是**防作弊计数器** —— 测试用它证明
"没有偷偷全量解码"。视图按列懒建并缓存，反复滚动不重建。

## 红线保真

| 数据 | 处理 |
|---|---|
| NULL vs 空字符串 | nullMask 区分，`isNull()` O(1)，**绝不混淆**（PRD §6.3.4） |
| BIGINT > 2^53 | 保持字符串，不进 Float64 |
| DATETIME(6) | 保持服务端原文字符串，不被 Date 吞掉微秒 |
| JSON | 保持原文字符串，不 `JSON.parse` |
| 二进制 | `decodeCell` 返回**拷贝**，调用方写不坏共享内存 |

## R10 字符串化数值的还原

R10 下 mysql2 可能把整数返回成字符串。MySQL 表格通过 [gridColumnTypes](../../apps/desktop/src/main/session-registry.ts) 按实际字段名匹配可见列声明，只有协议类型与声明同时支持数值时才尝试还原。不能按目录列下标给 `SELECT *` 的结果传类型，隐藏列会让后续字段错位。没有可信声明时省略 `encodeColumnar` 的第三个参数。

`safeToNumber()` 要求数值有限、转回字符串与原文完全一致，整数还必须在 JavaScript 的安全整数范围内。`9223372036854776000` 转成浮点数后字符串看似不变，但实际值是 `9223372036854775808`，所以应保留原文。`"007"` 和 `"10.00"` 也保留原文。

## 布局

每列占用 buffer 数（`bufferCounts`）：

| 类型码 | buffer 数 | 说明 |
|---|---|---|
| NULL | 0 | 整列全 NULL，不占数据 |
| F64 / BOOL / DATE | 2 | nullMask + values |
| STR / BIN | 3 | nullMask + offsets(Uint32) + bytes |
