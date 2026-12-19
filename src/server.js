import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { AuthManager, NeedsAuthError } from './auth/manager.js';
import { OAuthError, oauth } from './auth/oauth.js';
import { TokenStore } from './auth/tokenStore.js';
import { BaiduClient, BaiduError } from './baidu/client.js';
import { PanFiles } from './baidu/files.js';
import { ListingCache } from './baidu/listCache.js';
import { isUnderFolder, normalizeAppFolder, normalizeConfig, publicSettings } from './config.js';
import { configureAgents } from './download/http.js';
import { TaskQueue, toPublic } from './download/queue.js';
import { SseHub } from './events.js';
import { LocalFiles } from './local/files.js';
import { Logger } from './log.js';
import { readJson, writeJsonAtomic } from './store/jsonStore.js';
import { UA } from './util.js';

const execFileAsync = promisify(execFile);
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = path.join(rootDir, 'public');
const MAX_BODY = 4 * 1024 * 1024;
const SESSION_TTL = 7 * 24 * 3600_000;
const COOKIE = 'pb_sid';
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

/**
 * 每个响应都要带的安全响应头。framed：这份响应要显示在页面的隐藏框架里（下载出错时的提示靠它读出来），
 * 嵌入限制只放宽到本站，别的网站照样嵌不了。
 */
function securityHeaders({ framed = false } = {}) {
  return {
    'Content-Security-Policy': `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data:; connect-src 'self'; frame-ancestors ${framed ? "'self'" : "'none'"}; base-uri 'none'; form-action 'self'`,
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': framed ? 'SAMEORIGIN' : 'DENY',
  };
}

const SECURITY_HEADERS = securityHeaders();
/** 页面用隐藏框架打开的地址。出错时页面要从框架里读出错误信息，它们的错误响应不能禁止嵌入。 */
const FRAMED_PATHS = new Set(['/media', '/download']);

/** 允许写入配置文件的字段，防止接口被用来塞入任意内容。 */
const SETTING_KEYS = [
  'appKey', 'secretKey', 'appFolder', 'downloadDir', 'fileConcurrency', 'chunkConcurrency', 'maxConnections',
  'chunkSizeMB', 'speedLimitKBps', 'sameNamePolicy', 'verifyMd5', 'chunkRetries', 'taskRetries', 'apiMinIntervalSec',
  'listallMinIntervalSec', 'apiCooldownMin', 'host', 'port',
];

class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const isLoopback = (host) => LOOPBACK.has(host);

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 32);
  return `${salt.toString('hex')}:${hash.toString('hex')}`;
}

function verifyPassword(password, stored) {
  const [saltHex, hashHex] = String(stored ?? '').split(':');
  if (!saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length);
  return expected.length > 0 && crypto.timingSafeEqual(expected, actual);
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function sendJson(res, status, data, headers = SECURITY_HEADERS) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}

async function readBody(req, limit) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > limit) throw new HttpError(413, '请求体过大');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function parentDir(dir, root) {
  if (dir === root) return null;
  const i = dir.lastIndexOf('/');
  const parent = i <= 0 ? '/' : dir.slice(0, i);
  return isUnderFolder(parent, root) ? parent : root;
}

async function openFolder(dir) {
  if (process.platform === 'win32') {
    // explorer.exe 打开窗口后通常仍以退出码 1 结束，不能据此判断失败：只等进程成功启动，不等它退出
    await new Promise((resolve, reject) => {
      const child = spawn('explorer.exe', [dir], { detached: true, stdio: 'ignore' });
      child.once('error', reject);
      child.once('spawn', () => {
        child.unref();
        resolve();
      });
    });
    return;
  }
  await execFileAsync(process.platform === 'darwin' ? 'open' : 'xdg-open', [dir]);
}

async function main() {
  const dataDir = path.resolve(process.env.PBAIDU_DATA_DIR || path.join(rootDir, 'data'));
  await fs.mkdir(dataDir, { recursive: true });
  const log = new Logger();

  // ---------- 配置 ----------
  const configFile = path.join(dataDir, 'config.json');
  const raw = await readJson(configFile, null).catch((err) => {
    log.warn(`config.json 无法解析，改用默认配置：${err.message}`);
    return null;
  });
  const config = normalizeConfig(
    { appKey: process.env.PBAIDU_APP_KEY ?? '', secretKey: process.env.PBAIDU_APP_SECRET ?? '', ...(raw ?? {}) },
    { dataDir },
  );
  log.addSecret(config.secretKey);
  await fs.mkdir(config.downloadDir, { recursive: true });
  configureAgents(config.maxConnections);
  const saveConfig = () => writeJsonAtomic(configFile, config).catch((err) => log.error(`保存配置失败：${err.message}`));
  if (!config.appKey || !config.secretKey) {
    log.warn('尚未配置 AppKey / SecretKey：请在「设置」页填写百度网盘开放平台的应用凭证');
  }

  const loopbackOnly = isLoopback(config.host);
  // 监听非本机地址时必须有访问密码；没有就生成一个并只在控制台打印一次
  if (!loopbackOnly && !config.passwordHash) {
    const generated = crypto.randomBytes(9).toString('base64url');
    config.passwordHash = hashPassword(generated);
    await saveConfig();
    console.log(`\n监听 ${config.host} 需要访问密码。已为你生成：${generated}\n请妥善保存，之后可在「设置」页修改。\n`);
  }

  // ---------- 组装 ----------
  const sse = new SseHub();
  log.onLine((line) => sse.send('log', line));
  let queue; // 在下方赋值；授权状态回调可能早于赋值触发
  const tokens = new TokenStore(path.join(dataDir, 'auth.json'), log);
  await tokens.load();

  async function fetchAccount() {
    const record = tokens.get();
    if (!record) return;
    const info = await files.uinfo();
    await tokens.save({
      ...record,
      netdiskName: String(info.netdisk_name || info.baidu_name || ''),
      avatarUrl: String(info.avatar_url ?? ''),
      vipType: Number.isInteger(info.vip_type) ? info.vip_type : null,
      uk: info.uk != null ? String(info.uk) : null,
    });
    auth.notifyChanged();
  }

  const auth = new AuthManager({
    tokens,
    config,
    log,
    onChange: (state) => {
      sse.send('auth', state);
      queue?.releaseHold();
    },
    onAuthorized: fetchAccount,
  });
  const client = new BaiduClient({
    auth,
    config,
    log,
    onState: () => {
      sse.send('api', client.publicState());
      queue?.kick();
    },
  });
  const cache = new ListingCache({
    file: path.join(dataDir, 'cache', 'listings.json'),
    onError: (err) => log.warn(`保存目录缓存失败：${err.message}`),
  });
  await cache.load();
  const files = new PanFiles({ client, cache, log });
  queue = new TaskQueue({
    config,
    files,
    auth,
    log,
    file: path.join(dataDir, 'tasks.json'),
    emit: (event, data) => sse.send(event, data),
  });
  await queue.load();
  queue.speed.setRate(config.speedLimitKBps * 1024);
  queue.kick();
  const local = new LocalFiles({
    downloadDir: () => config.downloadDir,
    log,
    lockOf: (absPath) => {
      const task = queue.busyAt(absPath);
      return task ? `「${task.name}」正在下载，请先在「任务」页暂停` : null;
    },
  });

  // ---------- 访问控制 ----------
  const sessions = new Map();
  let needRestart = false;

  function authorized(req) {
    if (loopbackOnly) return true;
    const sid = parseCookies(req.headers.cookie)[COOKIE];
    if (!sid) return false;
    const expiresAt = sessions.get(sid);
    if (!expiresAt) return false;
    if (expiresAt < Date.now()) {
      sessions.delete(sid);
      return false;
    }
    return true;
  }

  function checkHost(req) {
    if (!loopbackOnly) return;
    const hostname = String(req.headers.host ?? '').replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1');
    // 防 DNS 重绑定：只接受直接通过本机地址访问
    if (!LOOPBACK.has(hostname)) throw new HttpError(403, `不允许的 Host：${req.headers.host}`);
  }

  // ---------- API ----------
  const loginFailures = [];

  async function api(req, res, url) {
    const method = req.method;
    const route = `${method} ${url.pathname}`;
    let body = {};
    if (method === 'POST' || method === 'PATCH') {
      const text = (await readBody(req, MAX_BODY)).toString('utf8');
      try {
        body = text ? JSON.parse(text) : {};
      } catch {
        throw new HttpError(400, '请求体不是合法的 JSON');
      }
    }

    if (route === 'POST /api/login') {
      const now = Date.now();
      while (loginFailures.length && now - loginFailures[0] > 5 * 60_000) loginFailures.shift();
      if (loginFailures.length >= 8) throw new HttpError(429, '尝试次数过多，请 5 分钟后再试');
      if (!verifyPassword(String(body.password ?? ''), config.passwordHash)) {
        loginFailures.push(now);
        throw new HttpError(401, '密码错误');
      }
      loginFailures.length = 0;
      const sid = crypto.randomBytes(24).toString('hex');
      sessions.set(sid, now + SESSION_TTL);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Set-Cookie': `${COOKIE}=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL / 1000}`,
        ...SECURITY_HEADERS,
      });
      res.end('{"ok":true}');
      return;
    }
    if (route === 'POST /api/logout') {
      const sid = parseCookies(req.headers.cookie)[COOKIE];
      if (sid) sessions.delete(sid);
      res.writeHead(200, { 'Set-Cookie': `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`, ...SECURITY_HEADERS });
      res.end('{"ok":true}');
      return;
    }

    if (route === 'GET /api/state') {
      return sendJson(res, 200, {
        auth: auth.publicState(),
        api: client.publicState(),
        settings: publicSettings(config),
        tasks: queue.tasks.map(toPublic),
        stats: queue.stats(),
        expansions: queue.publicExpansions(),
        logs: log.recent(300),
        loopbackOnly,
        needRestart,
      });
    }

    if (route === 'POST /api/auth/device/start') return sendJson(res, 200, { auth: await auth.startDeviceAuth() });
    if (route === 'POST /api/auth/device/cancel') {
      auth.cancelDeviceAuth();
      return sendJson(res, 200, { auth: auth.publicState() });
    }
    if (route === 'GET /api/auth/device/qrcode') {
      const qr = auth.device?.qrcodeUrl;
      // 二维码地址来自百度 OAuth 响应，这里再限定一次域名，避免被用来访问任意地址
      if (!qr || !qr.startsWith('https://openapi.baidu.com/')) throw new HttpError(404, '当前没有待授权的二维码');
      const upstream = await fetch(qr, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15_000) });
      if (!upstream.ok) throw new HttpError(502, `获取二维码失败（HTTP ${upstream.status}）`);
      const image = Buffer.from(await upstream.arrayBuffer());
      res.writeHead(200, {
        'Content-Type': upstream.headers.get('content-type') ?? 'image/png',
        'Cache-Control': 'no-store',
        'Content-Length': image.length,
      });
      res.end(image);
      return;
    }
    if (route === 'GET /api/auth/code/url') {
      return sendJson(res, 200, { url: oauth.authorizeUrl(config.appKey, 'oob', crypto.randomBytes(8).toString('hex')) });
    }
    if (route === 'POST /api/auth/code/exchange') {
      return sendJson(res, 200, { auth: await auth.exchangeCode(body.code) });
    }
    if (route === 'POST /api/auth/refresh') {
      await auth.refreshNow();
      return sendJson(res, 200, { auth: auth.publicState() });
    }
    if (route === 'POST /api/auth/account/refresh') {
      await fetchAccount();
      return sendJson(res, 200, { auth: auth.publicState() });
    }
    if (route === 'POST /api/auth/logout') {
      auth.cancelDeviceAuth();
      await auth.logout();
      return sendJson(res, 200, { auth: auth.publicState() });
    }

    if (route === 'GET /api/files') {
      const dir = normalizeAppFolder(url.searchParams.get('path') || config.appFolder);
      if (!isUnderFolder(dir, config.appFolder)) throw new HttpError(403, `只能浏览应用目录 ${config.appFolder}`);
      try {
        const meta = {};
        const list = await files.list(dir, { refresh: url.searchParams.get('refresh') === '1', meta });
        return sendJson(res, 200, {
          path: dir,
          root: config.appFolder,
          parent: parentDir(dir, config.appFolder),
          list,
          cached: !!meta.cached,
          fetchedAt: meta.fetchedAt ?? null,
        });
      } catch (err) {
        if (err.kind === 'notfound') {
          throw new HttpError(404, `${dir} 还不存在。首次使用请点击下方按钮创建应用目录`, 'DIR_NOT_FOUND');
        }
        if (err.kind === 'forbidden') {
          throw new HttpError(403, `${err.message}。本应用只能访问 ${config.appFolder}`);
        }
        throw err;
      }
    }
    if (route === 'POST /api/files/mkdir') {
      const dir = normalizeAppFolder(body.path || config.appFolder);
      if (!isUnderFolder(dir, config.appFolder)) throw new HttpError(403, `只能在 ${config.appFolder} 内创建目录`);
      await files.mkdir(dir);
      cache.invalidate('list|');
      return sendJson(res, 200, { ok: true, path: dir });
    }

    if (route === 'POST /api/tasks/precheck') return sendJson(res, 200, await queue.precheck(body.items));
    if (route === 'POST /api/tasks') {
      return sendJson(res, 200, await queue.addItems(body.items, {
        skipDownloaded: body.skipDownloaded === true,
        force: body.force === true,
      }));
    }
    if (route === 'POST /api/tasks/action') return sendJson(res, 200, queue.actionAll(body.action));
    const taskAction = /^\/api\/tasks\/([A-Za-z0-9_]+)\/action$/.exec(url.pathname);
    if (method === 'POST' && taskAction) {
      const task = queue.action(taskAction[1], body.action);
      return sendJson(res, 200, { task });
    }

    if (route === 'GET /api/settings') return sendJson(res, 200, { settings: publicSettings(config), needRestart });
    if (route === 'PATCH /api/settings') {
      const patch = {};
      for (const key of SETTING_KEYS) if (key in body) patch[key] = body[key];
      const previous = config;
      const next = normalizeConfig({ ...previous, ...patch }, { dataDir });
      // 留空表示保持不变，不允许通过接口把凭证清空
      next.secretKey = patch.secretKey ? next.secretKey : previous.secretKey;
      next.passwordHash = body.password ? hashPassword(String(body.password)) : previous.passwordHash;
      if (next.host !== previous.host || next.port !== previous.port) needRestart = true;
      Object.assign(config, next);
      log.addSecret(config.secretKey);
      await fs.mkdir(config.downloadDir, { recursive: true }).catch((err) => log.warn(`创建下载目录失败：${err.message}`));
      queue.speed.setRate(config.speedLimitKBps * 1024);
      configureAgents(config.maxConnections);
      await saveConfig();
      log.info('设置已保存' + (needRestart ? '（监听地址/端口需重启后生效）' : ''));
      sse.send('settings', publicSettings(config));
      return sendJson(res, 200, { settings: publicSettings(config), needRestart });
    }

    if (route === 'POST /api/open-downloads') {
      if (!loopbackOnly) throw new HttpError(403, '只有本机访问时才能打开目录');
      await openFolder(config.downloadDir).catch((err) => log.warn(`打开目录失败：${err.message}`));
      return sendJson(res, 200, { ok: true });
    }

    // ---------- 本地文件（「本地」页）----------
    if (route === 'GET /api/local/list') return sendJson(res, 200, await local.list(url.searchParams.get('path') || ''));
    if (route === 'POST /api/local/mkdir') return sendJson(res, 200, { path: await local.mkdir(body.path) });
    if (route === 'POST /api/local/move') {
      await local.move(body.from, body.to);
      return sendJson(res, 200, { ok: true });
    }
    if (route === 'POST /api/local/copy') return sendJson(res, 200, { path: await local.copy(body.path) });
    if (route === 'POST /api/local/remove') {
      await local.remove(body.path);
      return sendJson(res, 200, { ok: true });
    }
    // 多选下载到设备：先把选中的路径登记好，返回一个令牌，浏览器再用它打开 /download 取压缩包
    if (route === 'POST /api/local/download') return sendJson(res, 200, { token: await local.pack(body.paths) });
    if (route === 'POST /api/local/open') {
      if (!loopbackOnly) throw new HttpError(403, '只有本机访问时才能打开目录');
      await openFolder(await local.locate(body.path || '')).catch((err) => log.warn(`打开目录失败：${err.message}`));
      return sendJson(res, 200, { ok: true });
    }
    if (route === 'GET /api/logs') return sendJson(res, 200, { lines: log.recent(1000) });

    throw new HttpError(404, `未知接口：${route}`);
  }

  // ---------- 请求入口 ----------
  async function handle(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

    if (url.pathname === '/api/events' && req.method === 'GET') {
      checkHost(req);
      if (!(await authorized(req))) throw new HttpError(401, '需要登录', 'LOGIN');
      sse.handle(req, res);
      sse.sendTo(res, 'settings', publicSettings(config));
      sse.sendTo(res, 'auth', auth.publicState());
      sse.sendTo(res, 'api', client.publicState());
      sse.sendTo(res, 'tasks', queue.tasks.map(toPublic));
      sse.sendTo(res, 'stats', queue.stats());
      return;
    }

    // 本地文件的内容（播放 / 预览 / 单个文件保存到设备）。<video>、<img> 带不了 X-PB 头，所以不放在 /api/ 下；仍然校验 Host 与登录态
    if (url.pathname === '/media') {
      checkHost(req);
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, '方法不允许');
      if (!(await authorized(req))) throw new HttpError(401, '需要登录', 'LOGIN');
      await local.serve(req, res, url.searchParams.get('path') || '', { download: url.searchParams.get('download') === '1' });
      return;
    }

    // 多选下载的压缩包。地址里只带一个随机令牌，也带不了 X-PB 头，同 /media 一样不放在 /api/ 下；同样校验 Host 与登录态
    if (url.pathname === '/download' && req.method === 'GET') {
      checkHost(req);
      if (!(await authorized(req))) throw new HttpError(401, '需要登录', 'LOGIN');
      await local.sendZip(res, local.take(url.searchParams.get('token')));
      return;
    }

    if (url.pathname.startsWith('/api/')) {
      checkHost(req);
      // 所有接口都要求自定义请求头：跨站页面无法在未经 CORS 预检的情况下带上它
      if (req.headers['x-pb'] !== '1') throw new HttpError(403, '缺少校验请求头');
      if (req.method === 'OPTIONS') throw new HttpError(204, '');
      if (routeKey(req, url) !== 'POST /api/login' && !(await authorized(req))) throw new HttpError(401, '需要登录', 'LOGIN');
      await api(req, res, url);
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, '方法不允许');
    let rel = '/index.html';
    if (url.pathname !== '/') rel = decodeURIComponent(url.pathname);
    const file = path.resolve(publicDir, `.${rel}`);
    if (path.relative(publicDir, file).startsWith('..')) throw new HttpError(404, 'Not Found');
    const data = await fs.readFile(file).catch(() => null);
    if (!data) throw new HttpError(404, 'Not Found');
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': 'no-cache',
      ...SECURITY_HEADERS,
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  }

  const routeKey = (req, url) => `${req.method} ${url.pathname}`;

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      let status = err.status;
      if (!status) {
        if (err instanceof NeedsAuthError) status = 401;
        else if (err instanceof BaiduError) status = err.kind === 'cooldown' ? 429 : err.kind === 'auth' ? 401 : 502;
        else if (err instanceof OAuthError) status = 502;
        else status = 500;
      }
      if (status >= 500) log.error(`处理 ${req.method} ${urlOf(req)} 失败：${err.message}`);
      if (status === 204) {
        res.writeHead(204);
        res.end();
        return;
      }
      sendJson(res, status, {
        error: err.message || '服务端错误',
        code: err.code ?? err.kind ?? err.name,
        retryAt: err.retryAt,
      }, FRAMED_PATHS.has(urlOf(req)) ? securityHeaders({ framed: true }) : SECURITY_HEADERS);
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, resolve);
  });
  const displayHost = ['0.0.0.0', '::', '::1'].includes(config.host) ? (config.host === '::1' ? '[::1]' : '127.0.0.1') : config.host;
  log.info(`pbaidu 已启动：http://${displayHost}:${config.port}　数据目录 ${dataDir}　下载目录 ${config.downloadDir}`);
  log.info(auth.publicState().authorized ? `百度网盘已授权，应用目录 ${config.appFolder}` : '尚未授权百度网盘：请打开控制台扫码');
  if (!loopbackOnly) log.info(`正在监听 ${config.host}，访问控制台需要输入密码`);

  let closing = false;
  const shutdown = async (signal) => {
    if (closing) return;
    closing = true;
    log.info(`收到 ${signal}，正在停止…`);
    await queue.stop().catch(() => {});
    await cache.flush().catch(() => {});
    sse.close();
    server.close();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

const urlOf = (req) => {
  try {
    return new URL(req.url, 'http://x').pathname;
  } catch {
    return req.url;
  }
};

main().catch((err) => {
  if (err.code === 'EADDRINUSE') console.error(`端口被占用：${err.port}。请在「设置」页换一个端口，或关闭占用该端口的程序。`);
  else console.error('启动失败：', err);
  process.exit(1);
});
