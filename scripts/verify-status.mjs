// ⏭ 行由脚本的 skip() 产生。普通断言文字里的「已跳过」是产品文案。
export function detectSkip(line) {
  return /^(?:⏭|跳过[：:]|⚠.*跳过)|，(?:[1-9]\d* 跳过|跳过 [1-9]\d*)/.test(line.trim());
}
