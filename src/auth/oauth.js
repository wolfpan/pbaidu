import { UA } from '../util.js';

const OAUTH_BASE = 'https://openapi.baidu.com/oauth/2.0';
/** 官方要求 scope 固定为 basic,netdisk，否则调用接口会返回 errno=-6。 */
export const SCOPE = 'basic,netdisk';

export class OAuthError extends Error {
  constructor(code, description) {
    super(description ? `${code}：${description}` : String(code));
    this.name = 'OAuthError';
    this.code = code;
  }
}

/** 百度 OAuth 的响应可能是 JSON，也可能被包裹成 JSONP，统一解析成对象。 */
export function parseOAuthJson(text) {
  const tryParse = (s) => {
    try {
      return JSON.parse(s);
    } catch {
      return null;
    }
  };
  let data = tryParse(text);
  if (data) return data;
  const wrapped = /^\s*[\w.$]+\(([\s\S]*)\)\s*;?\s*$/.exec(text);
  if (wrapped && (data = tryParse(wrapped[1]))) return data;
  const i = text.indexOf('{');
  const j = text.lastIndexOf('}');
  if (i >= 0 && j > i && (data = tryParse(text.slice(i, j + 1)))) return data;
  return { _raw: text.slice(0, 200) };
}

async function oauthGet(pathname, params) {
  const url = new URL(OAUTH_BASE + pathname);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  const data = parseOAuthJson(text);
  if (!res.ok || data.error) {
    const detail = data.error_description ?? data.errmsg ?? data._raw ?? text.slice(0, 200);
    throw new OAuthError(data.error ?? `http_${res.status}`, detail);
  }
  return data;
}

export const oauth = {
  /** 授权码模式的授权页地址；未配置回调地址时可用 redirect_uri=oob，由用户手动把 code 粘贴回来。 */
  authorizeUrl(clientId, redirectUri, state, display = 'popup') {
    const url = new URL(`${OAUTH_BASE}/authorize`);
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: SCOPE,
      display,
      ...(state ? { state } : {}),
    }).toString();
    return url.href;
  },

  deviceStart(clientId) {
    return oauthGet('/device/code', { response_type: 'device_code', client_id: clientId, scope: SCOPE });
  },

  deviceToken(clientId, clientSecret, deviceCode) {
    return oauthGet('/token', {
      grant_type: 'device_token',
      code: deviceCode,
      client_id: clientId,
      client_secret: clientSecret,
    });
  },

  exchangeCode(clientId, clientSecret, code, redirectUri) {
    return oauthGet('/token', {
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
    });
  },

  refresh(clientId, clientSecret, refreshToken) {
    return oauthGet('/token', {
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: clientId,
      client_secret: clientSecret,
    });
  },
};
