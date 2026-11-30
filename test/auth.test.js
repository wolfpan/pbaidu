import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AuthManager, NeedsAuthError } from '../src/auth/manager.js';
import { OAuthError, parseOAuthJson } from '../src/auth/oauth.js';
import { TokenStore } from '../src/auth/tokenStore.js';
import { Logger } from '../src/log.js';

const DAY = 24 * 3600_000;

test('OAuth 响应解析：JSON、JSONP 包装、非 JSON', () => {
  assert.deepEqual(parseOAuthJson('{"access_token":"a"}'), { access_token: 'a' });
  assert.deepEqual(parseOAuthJson('callback({"access_token":"a"});'), { access_token: 'a' });
  assert.deepEqual(parseOAuthJson('&&{"access_token":"a"}&&'), { access_token: 'a' });
  assert.match(parseOAuthJson('<html>')._raw, /</);
  const err = new OAuthError('authorization_pending', '等待授权');
  assert.equal(err.code, 'authorization_pending');
  assert.match(err.message, /等待授权/);
});

async function setup(tokens = null) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pbaidu-auth-'));
  const log = new Logger({ stdout: false });
  const store = new TokenStore(path.join(dir, 'auth.json'), log);
  await store.load();
  if (tokens) await store.save(tokens);
  const calls = { refresh: 0, complete: 0 };
  const oauthClient = {
    refresh: async () => {
      calls.refresh += 1;
      if (calls.fail) throw new OAuthError('invalid_grant', 'invalid refresh');
      return { access_token: `at-${calls.refresh}`, refresh_token: `rt-${calls.refresh}`, expires_in: 2592000, scope: 'basic netdisk' };
    },
    deviceStart: async () => ({ device_code: 'dev-secret-code-123', user_code: 'abcd1234', qrcode_url: 'https://x/q.png', verification_url: 'https://x/device', expires_in: 300, interval: 5 }),
    deviceToken: async () => ({ access_token: 'at-dev', refresh_token: 'rt-dev', expires_in: 2592000, scope: 'basic netdisk' }),
  };
  const changes = [];
  const config = { appKey: 'ak', secretKey: 'sk' };
  const auth = new AuthManager({ oauthClient, tokens: store, config, log, onChange: (s) => changes.push(s) });
  return { auth, store, calls, changes, log, dir };
}

test('令牌未临近到期时不刷新；临近到期时并发调用只刷新一次，且新 refresh_token 落盘', async () => {
  const { auth, store, calls } = await setup({ accessToken: 'at-0', refreshToken: 'rt-0', expiresAt: Date.now() + 20 * DAY });
  assert.equal(await auth.ensureFreshToken(), 'at-0');
  assert.equal(calls.refresh, 0);

  await store.save({ accessToken: 'at-0', refreshToken: 'rt-0', expiresAt: Date.now() + DAY / 2 });
  const results = await Promise.all(Array.from({ length: 8 }, () => auth.ensureFreshToken()));
  assert.deepEqual(new Set(results), new Set(['at-1']));
  assert.equal(calls.refresh, 1);
  assert.equal(store.get().refreshToken, 'rt-1');

  // recover：令牌已被别人刷新过，直接复用，不再刷新
  assert.equal(await auth.recover('at-0'), 'at-1');
  assert.equal(calls.refresh, 1);
  // recover：当前令牌确实失效，强制刷新一次
  assert.equal(await auth.recover('at-1'), 'at-2');
  assert.equal(calls.refresh, 2);
});

test('刷新失败后标记需重新授权，且不再循环刷新', async () => {
  const { auth, store, calls, changes } = await setup({ accessToken: 'at-0', refreshToken: 'rt-0', expiresAt: Date.now() + DAY / 2 });
  calls.fail = true;
  await assert.rejects(auth.ensureFreshToken(), (err) => err instanceof NeedsAuthError && /重新扫码授权/.test(err.message));
  assert.equal(auth.publicState().reauthRequired, true);
  await assert.rejects(auth.ensureFreshToken(), NeedsAuthError);
  assert.equal(calls.refresh, 1);
  assert.equal(store.get().refreshToken, 'rt-0', '刷新失败时保留原有记录');
  assert.ok(changes.some((s) => s.reauthRequired));
});

test('没有授权：抛 NeedsAuthError；日志对令牌脱敏', async () => {
  const { auth, log } = await setup();
  await assert.rejects(auth.ensureFreshToken(), NeedsAuthError);
  assert.equal(auth.publicState().authorized, false);
  log.addSecret('secret-access-token-0');
  assert.equal(log.redact('token secret-access-token-0 here access_token=abc123&x=1'), 'token *** here access_token=***&x=1');
});

const waitFor = async (predicate, timeoutMs = 3000) => {
  const until = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > until) throw new Error('等待条件超时');
    await new Promise((r) => setTimeout(r, 5));
  }
};

test('设备码授权：发起后进入 pending，轮询成功后保存令牌且不下发设备码', async () => {
  const { auth, store, changes } = await setup();
  auth.pollIntervalMs = 5;
  const state = await auth.startDeviceAuth();
  assert.equal(state.device.status, 'pending');
  assert.equal(state.device.userCode, 'abcd1234');
  assert.equal(state.device.deviceCode, undefined, '设备码不下发给浏览器');
  await waitFor(() => auth.publicState().authorized && changes.some((s) => s.authorized), 3000, '授权完成通知');
  assert.equal(store.get()?.accessToken, 'at-dev');
  assert.equal(auth.publicState().device.status, 'authorized');
});
