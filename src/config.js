import path from 'node:path';
import { clamp, clampInt } from './util.js';

export const DEFAULT_APP_FOLDER = '/apps/pbaidu';
export const SAME_NAME_POLICIES = ['skip-if-same', 'skip', 'rename', 'overwrite'];
/** 分块大小下限（MB）。断流频繁的链路上小块更容易走完，所以不再强制 ≥ 4 MB。 */
export const MIN_CHUNK_SIZE_MB = 0.1;

export const DEFAULTS = {
  // 默认对所有网卡开放，配合访问密码使用；只想本机访问时改成 127.0.0.1
  host: '0.0.0.0',
  port: 8265,
  appFolder: DEFAULT_APP_FOLDER,
  downloadDir: '',
  // 连接数 = fileConcurrency × chunkConcurrency，且不超过 maxConnections
  fileConcurrency: 2,
  chunkConcurrency: 4,
  maxConnections: 16,
  // 8 MB 起步。块越大请求越少，但单块下载时间也越长；配合块内续传后，小分块
  // 在频繁断流的链路上同样能走完，所以下限放到 0.1 MB，由用户按链路质量自己取舍。
  chunkSizeMB: 8,
  speedLimitKBps: 0,
  sameNamePolicy: 'skip-if-same',
  verifyMd5: false,
  chunkRetries: 5,
  // 任务级自动重试：失败后重新排队，次数之内尽快重试；超过后排到队尾，等其它任务完成再继续重试
  taskRetries: 3,
  // 官方未公开频控数值，这里取保守值：xpan 接口 ≥1 秒一次，listall 官方建议 ≤8–10 次/分钟
  apiMinIntervalSec: 1,
  listallMinIntervalSec: 7,
  apiCooldownMin: 30,
};

export function normalizeAppFolder(value) {
  let s = String(value ?? '').trim().replace(/\\/g, '/');
  if (!s.startsWith('/')) s = `/${s}`;
  s = s.replace(/\/+$/, '');
  return s || '/';
}

export function isUnderFolder(pathname, root) {
  const r = normalizeAppFolder(root);
  const p = normalizeAppFolder(pathname);
  return p === r || p.startsWith(r === '/' ? '/' : `${r}/`);
}

function seconds(value, fallback) {
  const n = Number(value);
  return clamp(Number.isFinite(n) ? n : fallback, 0, 3600);
}

/** 保留一位小数的范围夹取：分块大小允许 0.1 MB 这样的细粒度。 */
function clampDecimal(value, min, max, fallback) {
  const n = Number(value);
  const v = Number.isFinite(n) && value !== '' ? n : fallback;
  return Math.round(clamp(v, min, max) * 10) / 10;
}

export function normalizeConfig(raw = {}, { dataDir } = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const cfg = { ...DEFAULTS, ...src };
  cfg.host = typeof cfg.host === 'string' && cfg.host.trim() ? cfg.host.trim() : DEFAULTS.host;
  cfg.port = clampInt(cfg.port, 1, 65535, DEFAULTS.port);
  cfg.appKey = String(cfg.appKey ?? '').trim();
  cfg.secretKey = String(cfg.secretKey ?? '').trim();
  cfg.passwordHash = typeof cfg.passwordHash === 'string' ? cfg.passwordHash : '';
  cfg.appFolder = normalizeAppFolder(cfg.appFolder);
  cfg.downloadDir = cfg.downloadDir
    ? path.resolve(String(cfg.downloadDir))
    : path.join(dataDir ?? process.cwd(), 'downloads');
  cfg.fileConcurrency = clampInt(cfg.fileConcurrency, 1, 8, DEFAULTS.fileConcurrency);
  cfg.maxConnections = clampInt(cfg.maxConnections, 1, 32, DEFAULTS.maxConnections);
  if (cfg.fileConcurrency > cfg.maxConnections) cfg.fileConcurrency = cfg.maxConnections;
  cfg.chunkConcurrency = clampInt(cfg.chunkConcurrency, 1, 8, DEFAULTS.chunkConcurrency);
  if (cfg.fileConcurrency * cfg.chunkConcurrency > cfg.maxConnections) {
    cfg.chunkConcurrency = Math.max(1, Math.floor(cfg.maxConnections / cfg.fileConcurrency));
  }
  cfg.chunkSizeMB = clampDecimal(cfg.chunkSizeMB, MIN_CHUNK_SIZE_MB, 256, DEFAULTS.chunkSizeMB);
  cfg.speedLimitKBps = clampInt(cfg.speedLimitKBps, 0, 100_000_000, 0);
  cfg.verifyMd5 = cfg.verifyMd5 === true || cfg.verifyMd5 === 'true' || cfg.verifyMd5 === 1;
  if (!SAME_NAME_POLICIES.includes(cfg.sameNamePolicy)) cfg.sameNamePolicy = DEFAULTS.sameNamePolicy;
  cfg.chunkRetries = clampInt(cfg.chunkRetries, 0, 20, DEFAULTS.chunkRetries);
  cfg.taskRetries = clampInt(cfg.taskRetries, 0, 20, DEFAULTS.taskRetries);
  cfg.apiMinIntervalSec = seconds(cfg.apiMinIntervalSec, DEFAULTS.apiMinIntervalSec);
  cfg.listallMinIntervalSec = seconds(cfg.listallMinIntervalSec, DEFAULTS.listallMinIntervalSec);
  cfg.apiCooldownMin = clampInt(cfg.apiCooldownMin, 1, 24 * 60, DEFAULTS.apiCooldownMin);
  return cfg;
}

/** 给浏览器的配置：不含 SecretKey 与密码哈希。 */
export function publicSettings(cfg) {
  const { secretKey, passwordHash, ...rest } = cfg;
  return { ...rest, secretKeySet: !!secretKey, passwordSet: !!passwordHash };
}
