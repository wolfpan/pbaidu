import { randomUUID } from 'node:crypto';
import { setTimeout as sleepTimer } from 'node:timers/promises';

/** 百度开放平台要求所有请求携带此 User-Agent；下载时缺失会命中防盗链（errno 31326）。 */
export const UA = 'pan.baidu.com';

export function sleep(ms, signal) {
  return sleepTimer(ms, undefined, signal ? { signal } : undefined);
}

export function abortError(message = '已停止') {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

export function isAbort(err) {
  return err?.name === 'AbortError' || err?.code === 'ABORT_ERR';
}

export function randomId(prefix = '') {
  return prefix + randomUUID().replace(/-/g, '').slice(0, 16);
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return clamp(Math.round(n), min, max);
}

/** 指数退避：base × 2^attempt，带 ±25% 抖动，避免多个请求同时重试。 */
export function backoffMs(baseMs, attempt, capMs = 120_000) {
  return Math.round(Math.min(capMs, baseMs * 2 ** attempt) * (0.75 + Math.random() * 0.5));
}

export function formatTime(ms) {
  if (!ms) return '';
  return new Date(ms).toLocaleString('zh-CN', { hour12: false });
}

export function formatBytes(n) {
  if (n == null || Number.isNaN(n)) return '';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let v = n;
  let i = -1;
  do {
    v /= 1024;
    i += 1;
  } while (v >= 1024 && i < units.length - 1);
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

/** 解析 Content-Range（如 bytes 0-99/1234）；总长未知（*）时 total 为 null。 */
export function parseContentRange(header) {
  if (!header) return null;
  const m = /bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec(String(header));
  if (!m) return null;
  return { start: Number(m[1]), end: Number(m[2]), total: m[3] === '*' ? null : Number(m[3]) };
}

export function looksLikeMd5(value) {
  return typeof value === 'string' && /^[0-9a-f]{32}$/i.test(value);
}
