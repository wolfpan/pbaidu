import { UA, backoffMs, formatTime, sleep } from '../util.js';

export class BaiduError extends Error {
  // kind: auth | throttle | cooldown | network | notfound | forbidden | fatal
  constructor(errno, message, { kind = 'fatal', request_id, retryAt } = {}) {
    super(message);
    this.name = 'BaiduError';
    this.errno = errno;
    this.kind = kind;
    this.requestId = request_id;
    this.retryAt = retryAt;
  }
}

/** 令牌失效类错误码：刷新 access_token 后重试一次。 */
const TOKEN_ERRNOS = new Set([-6, 20016, 20017, 31045]);
/** 频控：退避后重试。 */
const THROTTLE_ERRNOS = new Set([31034, -62]);
/** 访问次数达到上限：进入冷却，冷却期间不再发起任何网盘接口请求。 */
const QUOTA_ERRNOS = new Set([20012]);
const NOT_FOUND_ERRNOS = new Set([-9, 31066]);
const FORBIDDEN_ERRNOS = new Set([-7, 20011, 20013, 20020, 31024, 42213]);

export const ERRNO_TEXT = {
  '-9': '文件或目录不存在',
  '-7': '文件或目录名错误或无权访问',
  '-6': '身份验证失败',
  6: '暂不允许接入用户数据，请 10 分钟后重试',
  111: '有其他异步任务正在执行',
  20011: '应用授权用户数已达上限',
  20012: '访问超限，已触发限流',
  20013: '当前应用没有该接口权限',
  20016: 'access_token 已过期',
  20017: 'access_token 无效（授权可能已被撤销）',
  20020: '路径不在允许访问的范围内',
  31023: '参数错误',
  31024: '没有访问权限',
  31034: '命中接口频控',
  31045: 'access_token 验证未通过',
  31066: '文件不存在',
  42213: '共享目录鉴权失败',
};

// fs_id 是 uint64，超过 2^53 时 JSON.parse 会丢精度：先改成字符串再解析，全程按字符串保存
const FS_ID_RE = /"fs_id"\s*:\s*(\d{15,})/g;

export function parseBaiduJson(text) {
  if (typeof text !== 'string' || !text.trim()) return {};
  const safe = (s) => s.replace(FS_ID_RE, '"fs_id":"$1"');
  try {
    return JSON.parse(safe(text));
  } catch {
    const i = text.indexOf('{');
    const j = text.lastIndexOf('}');
    if (i >= 0 && j > i) {
      try {
        return JSON.parse(safe(text.slice(i, j + 1)));
      } catch {
        /* 落到下面的原文截断 */
      }
    }
    return { _raw: text.slice(0, 200) };
  }
}

export class BaiduClient {
  constructor({ auth, config, log, onState, sleep: sleepImpl = sleep }) {
    this.auth = auth;
    this.config = config;
    this.log = log;
    this.onState = onState;
    this.sleep = sleepImpl;
    this.nextAt = { api: 0, listall: 0 };
    this.cooldownUntil = 0;
    this.calls = [];
    this.lastError = null;
  }

  publicState() {
    return {
      callsLastHour: this.callsLastHour(),
      cooldownUntil: this.cooldownUntil > Date.now() ? this.cooldownUntil : 0,
      lastError: this.lastError,
    };
  }

  callsLastHour() {
    const since = Date.now() - 3600_000;
    this.calls = this.calls.filter((t) => t > since);
    return this.calls.length;
  }

  /**
   * 调用 xpan 接口并处理 errno。
   * @param pathname 形如 /xpan/file
   * @param opts.params 查询参数（不含 access_token）
   * @param opts.form  传了则为 POST 表单
   * @param opts.kind  'api' 或 'listall'（后者使用更长的最小间隔）
   */
  async request(pathname, { params = {}, form, kind = 'api' } = {}) {
    const method = form ? 'POST' : 'GET';
    let tokenUsed = null;
    let authRetries = 0;
    let throttleRetries = 0;
    let netRetries = 0;
    for (;;) {
      this.#assertNotCooling();
      await this.#waitTurn(kind);
      this.#assertNotCooling();
      const token = authRetries ? await this.auth.recover(tokenUsed) : await this.auth.ensureFreshToken();
      tokenUsed = token;
      const url = new URL(`https://pan.baidu.com/rest/2.0${pathname}`);
      url.searchParams.set('access_token', token);
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
      }
      this.calls.push(Date.now());
      let status = 0;
      let text = '';
      try {
        const res = await fetch(url, {
          method,
          headers: {
            'User-Agent': UA,
            Accept: 'application/json',
            ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
          },
          body: form ? new URLSearchParams(form).toString() : undefined,
          signal: AbortSignal.timeout(30_000),
        });
        status = res.status;
        text = await res.text();
      } catch (err) {
        if (netRetries >= 2) throw new BaiduError(0, `网络错误：${err.message}`, { kind: 'network' });
        netRetries += 1;
        this.log?.warn?.(`网盘接口网络错误（${pathname}）：${err.message}，稍后重试`);
        await this.sleep(backoffMs(2000, netRetries - 1));
        continue;
      }
      const data = parseBaiduJson(text);
      const errno = Number.isInteger(data.errno) ? data.errno : null;
      if (errno === 0) return data;
      if (errno === null) {
        if (status >= 500 && netRetries < 2) {
          netRetries += 1;
          await this.sleep(backoffMs(2000, netRetries - 1));
          continue;
        }
        const kind = status >= 500 ? 'network' : 'fatal';
        throw new BaiduError(status, `网盘接口返回异常（HTTP ${status}）${data._raw ? `：${data._raw}` : ''}`, { kind });
      }
      const detail = data.errmsg && data.errmsg !== 'succ' ? `，${data.errmsg}` : '';
      const message = `${ERRNO_TEXT[errno] ?? '网盘接口返回错误'}（errno=${errno}${detail}）`;
      this.lastError = { errno, message, at: Date.now() };
      if (TOKEN_ERRNOS.has(errno) && authRetries < 1) {
        authRetries += 1;
        this.log?.info?.(`网盘接口返回 ${errno}（令牌失效），刷新 access_token 后重试`);
        continue;
      }
      if (THROTTLE_ERRNOS.has(errno) && throttleRetries < 3) {
        const wait = backoffMs(15_000, throttleRetries);
        throttleRetries += 1;
        this.log?.warn?.(`网盘接口命中频控（errno=${errno}），${Math.round(wait / 1000)} 秒后重试`);
        await this.sleep(wait);
        continue;
      }
      if (QUOTA_ERRNOS.has(errno)) throw this.#enterCooldown(errno, message);
      const errorKind = TOKEN_ERRNOS.has(errno) ? 'auth'
        : THROTTLE_ERRNOS.has(errno) ? 'throttle'
          : NOT_FOUND_ERRNOS.has(errno) ? 'notfound'
            : FORBIDDEN_ERRNOS.has(errno) ? 'forbidden' : 'fatal';
      this.onState?.();
      throw new BaiduError(errno, message, { kind: errorKind, request_id: data.request_id });
    }
  }

  #assertNotCooling() {
    if (Date.now() >= this.cooldownUntil) return;
    throw new BaiduError(20012, `网盘接口冷却中，${formatTime(this.cooldownUntil)} 后恢复`, {
      kind: 'cooldown',
      retryAt: this.cooldownUntil,
    });
  }

  #enterCooldown(errno, message) {
    this.cooldownUntil = Date.now() + this.config.apiCooldownMin * 60_000;
    this.log?.warn?.(`网盘接口触发调用上限（errno=${errno}），冷却至 ${formatTime(this.cooldownUntil)}；已取得下载地址的任务会继续下载`);
    this.onState?.();
    return new BaiduError(errno, `${message}。接口进入冷却，${formatTime(this.cooldownUntil)} 后自动恢复`, {
      kind: 'cooldown',
      retryAt: this.cooldownUntil,
    });
  }

  /** 给每个接口类别预留下一次调用时刻，保证相邻两次调用不小于配置的最小间隔。 */
  async #waitTurn(kind) {
    const seconds = kind === 'listall' ? this.config.listallMinIntervalSec : this.config.apiMinIntervalSec;
    const now = Date.now();
    const at = Math.max(now, this.nextAt[kind]);
    this.nextAt[kind] = at + seconds * 1000;
    if (at > now) await this.sleep(at - now);
  }
}
