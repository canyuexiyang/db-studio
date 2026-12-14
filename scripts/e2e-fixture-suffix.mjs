export function e2eFixtureSuffix(fallback) {
  const suffix = process.env.DB_STUDIO_E2E_SUFFIX;
  if (suffix === undefined) return fallback();
  if (suffix.length !== 10 || !/^[a-f0-9]+$/.test(suffix)) {
    throw new Error('DB_STUDIO_E2E_SUFFIX 必须为 10 位小写十六进制');
  }
  return suffix;
}
