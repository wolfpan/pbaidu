import { formatTime, sleep } from '../util.js';
import { oauth } from './oauth.js';

const TOKEN_TTL_SEC = 2592000; // 官方：access_token 有效期 30 天
/** 官方要求"按需刷新"：距到期不足 1 天、或接口明确报令牌失效时才刷新。 */
const REFRESH_AHEAD_MS = 24 * 3600_000;

export class NeedsAuthError extends Error {
  constructor(message = '尚未授权百度网盘，请先点击右上角的账号完成授权') {
    super(message);
    this.name = 'NeedsAuthError';
    this.code = 'NEEDS_AUTH';
  }
}

export class AuthManager {
  constructor({ oauthClient = oauth, tokens, config, log, onChange, onAuthorized }) {
    this.oauth = oauthClient;
    this.tokens = tokens;
    this.config = config;
    this.log = log;
    this.onChange = onChange;
    this.onAuthorized = onAuthorized;
    this.device = null;
    this.reauthRequired = false;
    this.lastError = null;
    this.refreshChain = Promise.resolve();
    this.refreshing = null;
  }

  publicState() {
    const t = this.tokens.get();
    const d = this.device;
    return {
      authorized: !!t,
      account: t
        ? {
            netdiskName: t.netdiskName ?? '',
            avatarUrl: t.avatarUrl ?? '',
            vipType: t.vipType ?? null,
            uk: t.uk ?? null,
          }
        : null,
      expiresAt: t?.expiresAt ?? null,
      scope: t?.scope ?? null,
      reauthRequired: this.reauthRequired,
      lastError: this.lastError,
      device: d
        ? {
            userCode: d.userCode,
            verificationUrl: d.verificationUrl,
            qrcodeUrl: d.qrcodeUrl,
            expiresAt: d.expiresAt,
            status: d.status,
            error: d.error,
          }
        : null,
    };
  }

  notifyChanged() {
    this.onChange?.(this.publicState());
  }

  /** 设备码模式：不需要回调地址和公网域名，本机与服务器都适用。 */
  async startDeviceAuth() {
    if (this.device?.status === 'pending') return this.publicState();
    if (!this.config.appKey || !this.config.secretKey) {
      throw new Error('请先在「设置」页填写百度网盘开放平台的 AppKey 和 SecretKey');
    }
    const data = await this.oauth.deviceStart(this.config.appKey);
    if (!data.device_code || !data.user_code) throw new Error('获取设备码失败：百度未返回 device_code');
    this.log.addSecret(data.device_code);
    this.device = {
      deviceCode: data.device_code,
      userCode: String(data.user_code),
      verificationUrl: data.verification_url ?? 'https://openapi.baidu.com/device',
      qrcodeUrl: data.qrcode_url ?? '',
      expiresAt: Date.now() + (Number(data.expires_in) || 300) * 1000,
      interval: Math.max(5, Number(data.interval) || 5),
      status: 'pending',
      error: null,
    };
    this.log.info(`设备码已获取（用户码 ${this.device.userCode}），请用百度网盘 App 扫码，5 分钟内有效`);
    this.notifyChanged();
    this.#pollDevice().catch((err) => this.log.error('设备码轮询异常', err));
    return this.publicState();
  }

  cancelDeviceAuth() {
    if (this.device?.status === 'pending') {
      this.device.status = 'cancelled';
      this.notifyChanged();
    }
  }

  async exchangeCode(code) {
    const trimmed = String(code ?? '').trim();
    if (!trimmed) throw new Error('请粘贴授权码');
    if (!this.config.appKey || !this.config.secretKey) {
      throw new Error('请先在「设置」页填写百度网盘开放平台的 AppKey 和 SecretKey');
    }
    const data = await this.oauth.exchangeCode(this.config.appKey, this.config.secretKey, trimmed, 'oob');
    await this.#complete(data);
    return this.publicState();
  }

  /** 返回可用的 access_token；没有授权时抛 NeedsAuthError。 */
  async ensureFreshToken() {
    const t = this.tokens.get();
    if (!t?.accessToken) throw new NeedsAuthError();
    if (t.expiresAt - Date.now() > REFRESH_AHEAD_MS) return t.accessToken;
    return this.#refresh(false);
  }

  /**
   * 接口报令牌失效时的恢复：若令牌已被其它请求刷新过，直接复用；否则强制刷新一次。
   * 避免多个并发请求各自触发刷新（refresh_token 一次性，刷新越少越安全）。
   */
  async recover(tokenUsed) {
    const t = this.tokens.get();
    if (!t) throw new NeedsAuthError();
    if (t.accessToken !== tokenUsed) return t.accessToken;
    return this.#refresh(true);
  }

  refreshNow() {
    return this.#refresh(true);
  }

  async logout() {
    await this.tokens.clear();
    this.reauthRequired = false;
    this.lastError = null;
    this.log.info('已删除本机保存的授权令牌');
    this.notifyChanged();
  }

  async #refresh(force) {
    if (this.refreshing) return this.refreshing;
    const run = this.refreshChain
      .then(() => this.#doRefresh(force))
      .finally(() => {
        this.refreshing = null;
      });
    this.refreshing = run;
    this.refreshChain = run.catch(() => {});
    return run;
  }

  async #doRefresh(force) {
    const current = this.tokens.get();
    if (!current?.refreshToken) throw new NeedsAuthError();
    // 官方：刷新失败后旧 refresh_token 即失效，此时只能重新授权，不能循环重试
    if (this.reauthRequired) throw new NeedsAuthError(this.lastError ?? '授权已失效，请重新扫码授权');
    if (!force && current.expiresAt - Date.now() > REFRESH_AHEAD_MS) return current.accessToken;
    try {
      const data = await this.oauth.refresh(this.config.appKey, this.config.secretKey, current.refreshToken);
      if (!data.access_token) throw new Error('刷新响应中没有 access_token');
      const record = {
        ...current,
        accessToken: data.access_token,
        refreshToken: data.refresh_token || current.refreshToken,
        expiresAt: Date.now() + (Number(data.expires_in) || TOKEN_TTL_SEC) * 1000,
        scope: data.scope ?? current.scope,
      };
      // refresh_token 只能用一次：必须先把新值落盘，再开始使用新的 access_token
      await this.tokens.save(record);
      this.log.info(`access_token 已刷新，新的到期时间 ${formatTime(record.expiresAt)}`);
      this.notifyChanged();
      return record.accessToken;
    } catch (err) {
      this.reauthRequired = true;
      this.lastError = `刷新授权失败（${err.message}），请重新扫码授权`;
      this.log.error(this.lastError);
      this.notifyChanged();
      throw new NeedsAuthError(this.lastError);
    }
  }

  async #pollDevice() {
    const d = this.device;
    // 官方：两次轮询间隔必须大于 interval（≥5 秒），且总次数要少于 expires_in/interval
    // pollIntervalMs 仅供测试注入，缩短等待
    const delayMs = this.pollIntervalMs ?? d.interval * 1000 + 300;
    while (d.status === 'pending') {
      await sleep(delayMs);
      if (d.status !== 'pending') return;
      if (Date.now() >= d.expiresAt) {
        d.status = 'expired';
        this.log.warn('设备码已过期，请重新获取二维码');
        this.notifyChanged();
        return;
      }
      try {
        const data = await this.oauth.deviceToken(this.config.appKey, this.config.secretKey, d.deviceCode);
        // 令牌落盘成功后才把状态置为"已授权"，#complete 内部会发出变更通知
        await this.#complete(data);
        d.status = 'authorized';
        this.notifyChanged();
        return;
      } catch (err) {
        switch (err.code) {
          case 'authorization_pending':
            break;
          case 'slow_down':
            d.interval += 5;
            break;
          case 'expired_token':
            d.status = 'expired';
            this.log.warn('设备码已过期，请重新获取二维码');
            this.notifyChanged();
            return;
          case 'access_denied':
            d.status = 'denied';
            d.error = '你取消了授权';
            this.notifyChanged();
            return;
          default:
            d.status = 'error';
            d.error = err.message;
            this.log.error(`设备码授权失败：${err.message}`);
            this.notifyChanged();
            return;
        }
      }
    }
  }

  async #complete(data) {
    const record = {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: Date.now() + (Number(data.expires_in) || TOKEN_TTL_SEC) * 1000,
      scope: data.scope ?? '',
      authorizedAt: Date.now(),
      netdiskName: '',
      avatarUrl: '',
      vipType: null,
      uk: null,
    };
    await this.tokens.save(record);
    this.reauthRequired = false;
    this.lastError = null;
    this.log.info(`百度网盘授权成功，access_token 将于 ${formatTime(record.expiresAt)} 到期`);
    this.notifyChanged();
    // 账号信息（昵称、会员类型）在后台补全，不阻塞授权流程
    this.onAuthorized?.().catch((err) => this.log.warn(`获取账号信息失败：${err.message}`));
  }
}
