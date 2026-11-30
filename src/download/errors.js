import { abortError, isAbort } from '../util.js';

/**
 * 下载过程中的错误分类，决定重试策略：
 *   auth          令牌失效 → 刷新 access_token 后重试
 *   link-expired  dlink 过期（官方 8 小时） → 重新查询文件信息
 *   final-url     解析出的最终地址失效 → 回到 dlink 重新解析 302
 *   throttle      被限流 → 长退避
 *   network       连接中断 / 超时 / 5xx → 指数退避重试
 *   size-mismatch 云端文件大小与列表记录不一致
 *   range-ignored 服务器不支持 Range → 降级为单流
 *   fatal         不应重试的错误
 */
export class DownloadError extends Error {
  constructor(message, kind = 'fatal', extra = {}) {
    super(message);
    this.name = 'DownloadError';
    this.kind = kind;
    Object.assign(this, extra);
  }
}

export class RangeIgnoredError extends DownloadError {
  constructor() {
    super('服务器不支持 Range，改用单连接下载', 'range-ignored');
  }
}

const ERRNO_KIND = {
  '-6': 'auth',
  20016: 'auth',
  20017: 'auth',
  31045: 'auth',
  31034: 'throttle',
  20012: 'throttle',
  31360: 'link-expired',
  31326: 'fatal',
  31362: 'fatal',
  20011: 'fatal',
  20013: 'fatal',
  20020: 'fatal',
  9013: 'fatal',
  '-9': 'fatal',
  '-7': 'fatal',
};

const ERRNO_TEXT = {
  31360: '下载链接已过期',
  31326: '命中防盗链（User-Agent 异常）',
  31362: '下载链接签名不完整',
  31363: '云端文件分片缺失',
  20011: '路径不在允许访问的范围内',
  20013: '当前应用没有该接口权限',
  20020: '路径不在允许访问的范围内',
  9013: '账号状态异常（hit black uid），请在百度网盘 App 内联系客服',
  31045: 'access_token 验证未通过',
  '-6': '身份验证失败',
  '-9': '文件不存在',
};

const NET_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'EPIPE',
  'ENETDOWN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ECONNABORTED',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
]);
const NET_MESSAGES = /socket hang up|premature close|aborted|other side closed|timed out|timeout/i;

/** 响应体若是百度错误 JSON（含整数 errno 或 OAuth 风格 error），返回解析后的对象。 */
export function parseJsonError(body) {
  if (!body) return null;
  const text = String(body).trim();
  if (!text.startsWith('{')) return null;
  try {
    const data = JSON.parse(text);
    if (data && typeof data === 'object' && (Number.isInteger(data.errno) || typeof data.error === 'string')) return data;
  } catch {
    /* 不是 JSON */
  }
  return null;
}

export function classifyHttpError(status, body) {
  const data = parseJsonError(body);
  if (data) {
    if (Number.isInteger(data.errno) && data.errno !== 0) {
      const kind = ERRNO_KIND[data.errno] ?? 'fatal';
      const detail = data.show_msg || data.errmsg || '';
      const text = ERRNO_TEXT[data.errno] ? `：${ERRNO_TEXT[data.errno]}` : '';
      return new DownloadError(`百度返回 errno=${data.errno}${detail ? `（${detail}）` : ''}${text}`, kind, { errno: data.errno });
    }
    if (typeof data.error === 'string') {
      const kind = /token|auth/i.test(data.error) ? 'auth' : 'fatal';
      return new DownloadError(`OAuth 错误 ${data.error}${data.error_description ? `：${data.error_description}` : ''}`, kind);
    }
  }
  if (status === 401) return new DownloadError('HTTP 401：鉴权失败', 'auth', { status });
  if (status === 403 || status === 410) return new DownloadError(`HTTP ${status}：下载地址已失效`, 'final-url', { status });
  if (status === 429) return new DownloadError('HTTP 429：被限流，稍后重试', 'throttle', { status });
  if (status === 416) return new DownloadError('HTTP 416：请求范围越界', 'fatal', { status });
  if (status >= 500) return new DownloadError(`HTTP ${status}：服务端错误`, 'network', { status });
  return new DownloadError(`HTTP ${status}`, 'fatal', { status });
}

export function classifyException(err) {
  if (err instanceof DownloadError) return err;
  if (isAbort(err)) return abortError();
  if (NET_CODES.has(err?.code) || NET_MESSAGES.test(err?.message ?? '')) {
    return new DownloadError(`网络错误：${err.message}`, 'network', { cause: err });
  }
  if (err?.code === 'ENOSPC') return new DownloadError('磁盘空间不足', 'fatal', { cause: err });
  return new DownloadError(err?.message || String(err), 'fatal', { cause: err });
}
