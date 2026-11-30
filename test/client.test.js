import assert from 'node:assert/strict';
import test from 'node:test';
import { BaiduClient, parseBaiduJson } from '../src/baidu/client.js';
import { silentLog } from './helpers.js';

const realFetch = globalThis.fetch;

async function withFetch(impl, fn) {
  globalThis.fetch = impl;
  try {
    return await fn();
  } finally {
    globalThis.fetch = realFetch;
  }
}

const jsonResponse = (data, status = 200) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(data) });

function makeClient(fetchImpl, authOverrides = {}) {
  const calls = [];
  const auth = {
    ensureFreshToken: async () => 'old',
    recover: async () => 'new',
    ...authOverrides,
  };
  const client = new BaiduClient({
    auth,
    config: { apiMinIntervalSec: 0, listallMinIntervalSec: 0, apiCooldownMin: 30 },
    log: silentLog,
    sleep: async () => {},
  });
  return { client, calls };
}

test('fs_id 超过 2^53 时不丢精度', () => {
  const data = parseBaiduJson('{"errno":0,"list":[{"fs_id":12345678901234567890,"server_filename":"a"},{"fs_id":123}]}');
  assert.equal(data.list[0].fs_id, '12345678901234567890');
  assert.equal(data.list[1].fs_id, 123);
  assert.deepEqual(parseBaiduJson('<html>oops</html>')._raw.length > 0, true);
});

test('令牌失效（-6）：刷新一次后重试成功', async () => {
  let hits = 0;
  const { client } = makeClient();
  await withFetch(async (url) => {
    hits += 1;
    return jsonResponse({ errno: url.searchParams.get('access_token') === 'old' ? -6 : 0, list: [] });
  }, async () => {
    const data = await client.request('/xpan/file', { params: { method: 'list' } });
    assert.deepEqual(data, { errno: 0, list: [] });
    assert.equal(hits, 2);
  });
});

test('频控（31034）：退避后重试，成功后返回', async () => {
  let hits = 0;
  const { client } = makeClient();
  await withFetch(async () => {
    hits += 1;
    return jsonResponse({ errno: hits < 3 ? 31034 : 0 });
  }, async () => {
    const data = await client.request('/xpan/file', { params: { method: 'list' } });
    assert.equal(data.errno, 0);
    assert.equal(hits, 3);
  });
});

test('访问上限（20012）：进入冷却，冷却期内不再发请求', async () => {
  let hits = 0;
  const { client } = makeClient();
  await withFetch(async () => {
    hits += 1;
    return jsonResponse({ errno: 20012 });
  }, async () => {
    await assert.rejects(client.request('/xpan/file', { params: { method: 'list' } }), (err) => {
      assert.equal(err.kind, 'cooldown');
      assert.ok(err.retryAt > Date.now());
      return true;
    });
    assert.equal(hits, 1);
    await assert.rejects(client.request('/xpan/file', { params: { method: 'list' } }), (err) => err.kind === 'cooldown');
    assert.equal(hits, 1);
    assert.ok(client.publicState().cooldownUntil > Date.now());
  });
});

test('不可恢复的错误：原样抛出，不重试', async () => {
  let hits = 0;
  const { client } = makeClient();
  await withFetch(async () => {
    hits += 1;
    return jsonResponse({ errno: -9, errmsg: '文件或目录不存在' });
  }, async () => {
    await assert.rejects(client.request('/xpan/file', { params: { method: 'list' } }), (err) => {
      assert.equal(err.kind, 'notfound');
      assert.match(err.message, /errno=-9/);
      return true;
    });
    assert.equal(hits, 1);
  });
});

test('没有授权：直接抛 NeedsAuthError，不发请求', async () => {
  const err = Object.assign(new Error('尚未授权'), { name: 'NeedsAuthError' });
  const { client } = makeClient(null, { ensureFreshToken: async () => { throw err; } });
  await withFetch(async () => { throw new Error('不应发请求'); }, async () => {
    await assert.rejects(client.request('/xpan/file'), (e) => e === err);
  });
});

test('请求携带官方要求的 User-Agent，并记录调用次数', async () => {
  let ua = null;
  const { client } = makeClient();
  await withFetch(async (url, init) => {
    ua = init.headers['User-Agent'];
    return jsonResponse({ errno: 0 });
  }, async () => {
    await client.request('/xpan/nas', { params: { method: 'uinfo' } });
    assert.equal(ua, 'pan.baidu.com');
    assert.equal(client.callsLastHour(), 1);
  });
});
