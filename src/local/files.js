import crypto from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { PART_EXT } from '../download/engine.js';
import { nameProblem } from '../download/sanitize.js';
import { uniquePath } from '../download/targets.js';
import { zipData, zipPlan, zipStream } from './zip.js';

/**
 * 预览时允许内联返回的类型。其它一律按附件下载：
 * 下载目录里可能有网页、脚本，内联返回会让它们在控制台的源下执行。
 */
const INLINE_TYPES = new Map(Object.entries({
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska',
  avi: 'video/x-msvideo', wmv: 'video/x-ms-wmv', flv: 'video/x-flv', mpg: 'video/mpeg', mpeg: 'video/mpeg',
  ogv: 'video/ogg', '3gp': 'video/3gpp', ts: 'video/mp2t', m2ts: 'video/mp2t', mts: 'video/mp2t',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg',
  opus: 'audio/ogg', flac: 'audio/flac', wma: 'audio/x-ms-wma', ape: 'audio/x-ape', aiff: 'audio/aiff', aif: 'audio/aiff',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp',
  avif: 'image/avif', ico: 'image/x-icon',
  pdf: 'application/pdf',
}));

const fail = (status, message, code) => {
  throw Object.assign(new Error(message), { status, code });
};

/** child 是否落在 parent 之外；两者相等不算在外。 */
function outside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

const samePath = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

/** child 是否严格位于 parent 之内（不含相等）。 */
const within = (parent, child) => path.relative(parent, child) !== '' && !outside(parent, child);

/** 文件夹在前，各自按名称。 */
const byKindAndName = (a, b) => (a.isDir === b.isDir ? 0 : a.isDir ? -1 : 1) || a.name.localeCompare(b.name, 'zh-CN');

/**
 * 递归统计文件夹里所有文件的数量、总大小和未完成数（列表顶部的汇总用）。
 * 和列表一样不展示断点文件；符号链接不跟进，免得统计到下载目录外面或绕圈。
 */
async function statsOf(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const parts = await Promise.all(
    entries.map(async (e) => {
      if (e.name.endsWith(`${PART_EXT}.json`)) return null;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) return statsOf(abs).catch(() => null);
      if (!e.isFile()) return null;
      const st = await fs.stat(abs).catch(() => null);
      if (!st) return null;
      return { files: 1, size: st.size, partial: e.name.endsWith(PART_EXT) ? 1 : 0 };
    }),
  );
  const total = { files: 0, size: 0, partial: 0 };
  for (const p of parts) {
    if (!p) continue;
    total.files += p.files;
    total.size += p.size;
    total.partial += p.partial;
  }
  return total;
}

/** 登记好的下载多久之内可以来取：只需覆盖"登记完马上开始下载"和浏览器的自动重试。 */
const DOWNLOAD_TTL = 10 * 60_000;

async function exists(file) {
  try {
    await fs.lstat(file);
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

/** 把相对路径拆成"所在目录"和"最后一段名字"。 */
function splitRel(rel) {
  const s = String(rel ?? '');
  const i = s.lastIndexOf('/');
  return { parent: i >= 0 ? s.slice(0, i) : '', name: i >= 0 ? s.slice(i + 1) : s };
}

function contentFilename(name) {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/** 文件系统错误 → 能看懂的接口错误。 */
function translate(err, action) {
  if (err.status) return err;
  const table = {
    ENOENT: [404, `${action}失败：文件不存在，可能刚被移动或删除`],
    EBUSY: [423, `${action}失败：文件正被其它程序占用，请关闭后再试`],
    EPERM: [423, `${action}失败：文件或文件夹正被占用（比如正在播放、在资源管理器里打开），或没有权限`],
    EACCES: [403, `${action}失败：没有权限`],
    ENOTEMPTY: [409, `${action}失败：目标位置已有同名的文件夹`],
    ENOSPC: [507, `${action}失败：磁盘空间不足`],
  };
  const [status, message] = table[err.code] ?? [500, `${action}失败：${err.message}`];
  return Object.assign(new Error(message), { status, code: err.code });
}

/**
 * 解析单段 Range：bytes=a-b / a- / -n。
 * 返回 {start, end}；语法不支持（多段等）返回 undefined，应当忽略；语法正确但超出文件返回 null，应当回 416。
 */
export function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header ?? '').trim());
  if (!m || (!m[1] && !m[2])) return undefined;
  let start;
  let end;
  if (!m[1]) {
    start = Math.max(size - Number(m[2]), 0);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  }
  return start <= end && start < size ? { start, end } : null;
}

/**
 * 下载目录里的本地文件管理（「本地」页）。
 * 对外一律使用"相对下载目录、用 / 分隔"的路径；解析后必须落在下载目录内，
 * 符号链接解析后的真实路径也算，越界直接拒绝。
 */
export class LocalFiles {
  constructor({ downloadDir, log, lockOf, downloadTtl = DOWNLOAD_TTL }) {
    this.downloadDir = downloadDir; // () => 绝对路径
    this.log = log;
    this.lockOf = lockOf; // (绝对路径) => 占用说明；没有占用返回空
    this.downloadTtl = downloadTtl;
  }

  /** 登记好的"下载到设备"：令牌 → 压缩包条目。 */
  #pending = new Map();

  get #root() {
    return path.resolve(this.downloadDir());
  }

  /** 词法解析：不要求存在，只保证落在下载目录内。开头带不带 / 都一样，按相对路径处理。 */
  #lexical(rel) {
    const given = String(rel ?? '');
    if (given.includes('\0')) fail(400, '路径不合法');
    const segments = given.replace(/\\/g, '/').split('/').filter((s) => s && s !== '.');
    const abs = path.resolve(this.#root, ...segments);
    if (outside(this.#root, abs)) fail(403, '只能访问下载目录内的位置', 'OUTSIDE');
    return abs;
  }

  #rel(abs) {
    return path.relative(this.#root, abs).split(path.sep).join('/');
  }

  /** 已存在的路径：符号链接解析后也必须在下载目录内。 */
  async #existing(rel) {
    const abs = this.#lexical(rel);
    let realRoot;
    let real;
    try {
      [realRoot, real] = await Promise.all([fs.realpath(this.#root), fs.realpath(abs)]);
    } catch (err) {
      if (err.code === 'ENOENT') fail(404, '文件不存在，可能刚被移动或删除', 'NOENT');
      throw translate(err, '访问');
    }
    if (outside(realRoot, real)) fail(403, '只能访问下载目录内的位置', 'OUTSIDE');
    return abs;
  }

  async #dir(rel) {
    const abs = await this.#existing(rel);
    if (!(await fs.stat(abs)).isDirectory()) fail(400, '这不是文件夹');
    return abs;
  }

  /** 操作对象：必须存在、不能是下载目录本身、不能正被任务写入。 */
  async #target(rel) {
    const abs = await this.#existing(rel);
    if (this.#rel(abs) === '') fail(400, '不能对下载目录本身执行这个操作');
    const why = this.lockOf?.(abs);
    if (why) fail(409, why, 'LOCKED');
    return abs;
  }

  /** 没下完的半成品只能删除：改名或挪走后，任务续传时就找不到它了。 */
  async #whole(rel) {
    const abs = await this.#target(rel);
    if (abs.endsWith(PART_EXT)) fail(400, '这个文件还没下完，只能删除', 'PARTIAL');
    return abs;
  }

  async #run(fn, action) {
    try {
      return await fn();
    } catch (err) {
      throw translate(err, action);
    }
  }

  // ---------- 查询 ----------

  async list(rel) {
    const dir = await this.#dir(rel);
    const current = this.#rel(dir);
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const [list, stats] = await Promise.all([
      Promise.all(
        entries
          // 断点文件是内部状态，不展示；半成品文件保留，由界面标注"未完成"
          .filter((e) => !e.name.endsWith(`${PART_EXT}.json`))
          .map(async (e) => {
            const abs = path.join(dir, e.name);
            const st = await fs.stat(abs).catch(() => null); // 列到一半被删掉的直接跳过
            if (!st || (!st.isFile() && !st.isDirectory())) return null;
            const partial = st.isFile() && e.name.endsWith(PART_EXT);
            const base = partial ? e.name.slice(0, -PART_EXT.length) : e.name;
            return {
              name: e.name,
              path: this.#rel(abs),
              isDir: st.isDirectory(),
              size: st.isFile() ? st.size : 0,
              mtime: st.mtimeMs,
              // 下载完成时会把修改时间改成网盘上的时间，所以"下载日期"取创建时间（即开始落盘的时间）
              createdAt: st.birthtimeMs || st.ctimeMs || st.mtimeMs,
              ext: st.isDirectory() ? '' : path.extname(base).slice(1).toLowerCase(),
              partial,
              locked: !!this.lockOf?.(abs),
            };
          }),
      ),
      statsOf(dir),
    ]);
    // 下载目录所在分区还剩多少空间：块数以 frsize 为单位（POSIX 定义），个别文件系统没有时退回 bsize；
    // bavail 是普通用户还能用的量（ext4 给 root 预留的不算），和 df 的 Avail 一致
    const disk = await fs
      .statfs(dir, { bigint: true })
      .then((s) => {
        const unit = BigInt(s.frsize || s.bsize);
        return { free: Number(s.bavail * unit), total: Number(s.blocks * unit) };
      })
      .catch(() => null);
    return { path: current, parent: current === '' ? null : splitRel(current).parent, root: this.#root, disk, stats, list: list.filter(Boolean) };
  }

  /** 路径对应的绝对路径（给"在文件管理器中打开"用）。 */
  locate(rel) {
    return this.#existing(rel);
  }

  // ---------- 操作 ----------

  async remove(rel) {
    const abs = await this.#target(rel);
    await this.#run(() => fs.rm(abs, { recursive: true }), '删除');
    if (abs.endsWith(PART_EXT)) await fs.rm(`${abs}.json`, { force: true }).catch(() => {});
    this.log.info(`已删除本地文件：${abs}`);
  }

  /** 重命名和移动是同一件事：to 是新的完整相对路径。 */
  async move(fromRel, toRel) {
    const from = await this.#whole(fromRel);
    const { parent, name } = splitRel(toRel);
    const problem = nameProblem(name);
    if (problem) fail(400, `名称不合法：${problem}`);
    const dest = path.join(await this.#dir(parent), name);
    if (samePath(from, dest)) {
      // Windows 不分大小写：只改大小写的重命名是允许的，其余"原地不动"没有意义
      if (from === dest) fail(400, '文件已经在目标位置');
    } else {
      if (within(from, dest)) fail(400, '不能把文件夹移动到它自己的子文件夹里');
      if (await exists(dest)) fail(409, '目标位置已有同名的文件或文件夹');
    }
    await this.#run(() => fs.rename(from, dest), '移动');
    this.log.info(`已移动本地文件：${from} → ${dest}`);
  }

  async copy(rel) {
    const from = await this.#whole(rel);
    const isDir = (await fs.stat(from)).isDirectory();
    const dest = await this.#sibling(from, isDir);
    await this.#run(() => fs.cp(from, dest, { recursive: isDir, force: false, errorOnExist: true }), '复制');
    this.log.info(`已复制本地文件：${from} → ${dest}`);
    return this.#rel(dest);
  }

  /** 同目录下的"名称 (n)"。文件夹名里的点不是扩展名，不能交给 uniquePath 处理。 */
  async #sibling(abs, isDir) {
    if (!isDir) return uniquePath(path.dirname(abs), path.basename(abs));
    const dir = path.dirname(abs);
    const base = path.basename(abs);
    for (let i = 1; i < 1000; i += 1) {
      const candidate = path.join(dir, `${base} (${i})`);
      if (!(await exists(candidate))) return candidate;
    }
    return path.join(dir, `${base} (${Date.now()})`);
  }

  async mkdir(rel) {
    const { parent, name } = splitRel(rel);
    const problem = nameProblem(name);
    if (problem) fail(400, `名称不合法：${problem}`);
    const dest = path.join(await this.#dir(parent), name);
    if (await exists(dest)) fail(409, '这里已经有同名的文件或文件夹');
    await this.#run(() => fs.mkdir(dest), '新建文件夹');
    this.log.info(`已新建文件夹：${dest}`);
    return this.#rel(dest);
  }

  // ---------- 保存到设备（「本地」页多选 →「下载到本地」）----------

  /**
   * 把选中的文件和文件夹收成压缩包的条目清单，返回 { entries, name }（name 是压缩包的文件名）。
   * 先收清单再开始发送：浏览器要有总大小才能显示进度，路径出问题也要在开头就报出来，
   * 而不是下载到一半才断。
   */
  async collect(rels) {
    if (!Array.isArray(rels) || !rels.length) fail(400, '没有选择要下载的内容');
    if (rels.some((rel) => typeof rel !== 'string')) fail(400, '路径不合法');
    const picked = [];
    // 路径短的先处理：选了文件夹就不用再选里面的，否则同一个文件会在压缩包里出现两次
    for (const rel of [...new Set(rels)].sort((a, b) => a.length - b.length)) {
      const abs = await this.#existing(rel);
      if (this.#rel(abs) === '') fail(400, '不能下载下载目录本身');
      const st = await fs.stat(abs);
      const isDir = st.isDirectory();
      if (!isDir && !st.isFile()) fail(415, '只能下载普通的文件或文件夹');
      if (st.isFile() && abs.endsWith(PART_EXT)) fail(400, `「${path.basename(abs)}」还没下完，不能下载`, 'PARTIAL');
      if (picked.some((p) => p.isDir && within(p.abs, abs))) continue;
      picked.push({ name: path.basename(abs), abs, isDir, size: st.size, mtime: st.mtimeMs });
    }
    picked.sort(byKindAndName);
    const entries = [];
    for (const item of picked) entries.push(...(await this.#collect(item)));
    // 压缩包的名字：只选了一个文件夹就用它的名字，否则用所在文件夹的名字
    const parent = this.#rel(path.dirname(picked[0].abs));
    const title = picked.length === 1 && picked[0].isDir ? picked[0].name : parent.split('/').pop() || '下载目录';
    return { entries, name: `${title}.zip` };
  }

  /**
   * 登记一次下载，返回令牌。选中的路径可能有成千上万个，放不进地址栏，而下载只能靠打开一个地址来触发
   * （浏览器才肯存成文件）：所以先在这里把条目清单收好，浏览器拿着令牌用 GET 来取压缩包。
   */
  async pack(rels) {
    const bundle = await this.collect(rels);
    const now = Date.now();
    for (const [key, job] of this.#pending) if (job.expiresAt < now) this.#pending.delete(key);
    const token = crypto.randomBytes(18).toString('base64url');
    this.#pending.set(token, { ...bundle, expiresAt: now + this.downloadTtl });
    return token;
  }

  /** 按令牌取回登记的压缩包。有效期内可以重复取：浏览器重试时会拿同一个地址再来一次。 */
  take(token) {
    const job = this.#pending.get(String(token ?? ''));
    if (!job || job.expiresAt < Date.now()) fail(404, '下载链接已失效，请重新选择', 'EXPIRED');
    return job;
  }

  /** 文件夹先给出目录项本身，再列出里面的内容（文件夹在前，各自按名称，和「本地」页一致）。 */
  async #collect(item) {
    if (!item.isDir) return [item];
    const out = [{ ...item, name: `${item.name}/` }];
    const children = await this.#run(() => fs.readdir(item.abs, { withFileTypes: true }), '读取文件夹');
    const sorted = children
      // 半成品和断点文件是下载中途的状态，不算文件夹的内容；符号链接不跟进
      .filter((c) => !c.name.endsWith(PART_EXT) && !c.name.endsWith(`${PART_EXT}.json`) && (c.isFile() || c.isDirectory()))
      .map((c) => ({ name: c.name, isDir: c.isDirectory() }))
      .sort(byKindAndName);
    for (const c of sorted) {
      const abs = path.join(item.abs, c.name);
      const st = await fs.stat(abs).catch(() => null); // 列到一半被删掉的直接跳过
      if (!st) continue;
      out.push(...(await this.#collect({ name: `${item.name}/${c.name}`, abs, isDir: c.isDir, size: st.size, mtime: st.mtimeMs })));
    }
    return out;
  }

  /** 把收好的条目写成 zip 流发给浏览器，发完（或者中途断掉）才返回。 */
  async sendZip(res, { entries, name }) {
    const plan = zipPlan(entries);
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; ${contentFilename(name)}`,
      'Content-Length': plan.size,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    const body = zipStream(zipData(entries, plan));
    try {
      // 浏览器取消下载时，pipeline 会把读取一并掐断，不会把剩下的文件接着读完
      await pipeline(body, res);
    } catch (err) {
      // 连接已经断了，只能到此为止；读盘出错记一笔，取消下载就不用记
      if (err.code !== 'ERR_STREAM_PREMATURE_CLOSE') this.log.warn(`发送压缩包中断：${err.message}`);
    }
  }

  // ---------- 内容流（播放 / 预览 / 保存到设备） ----------

  /** download：不看类型，一律按附件下载（「本地」页的「下载到本地」）。 */
  async serve(req, res, rel, { download = false } = {}) {
    const abs = await this.#existing(rel);
    const st = await fs.stat(abs);
    if (!st.isFile()) fail(415, download ? '只能下载文件' : '只能预览文件');
    if (download && abs.endsWith(PART_EXT)) fail(400, '这个文件还没下完，不能下载', 'PARTIAL');
    const type = INLINE_TYPES.get(path.extname(abs).slice(1).toLowerCase());
    const headers = {
      'Content-Type': type ?? 'application/octet-stream',
      'Content-Disposition': `${type && !download ? 'inline' : 'attachment'}; ${contentFilename(path.basename(abs))}`,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      // sandbox：即使被当成页面打开（比如直接打开视频地址），也不能执行脚本。
      // PDF 交给浏览器自带的阅读器显示，不能加 sandbox，否则部分浏览器拒绝渲染
      'Content-Security-Policy': type === 'application/pdf' ? "frame-ancestors 'self'" : "sandbox; frame-ancestors 'self'",
    };

    const range = req.headers.range ? parseRange(req.headers.range, st.size) : undefined;
    if (req.headers.range && range === null) {
      res.writeHead(416, { ...headers, 'Content-Range': `bytes */${st.size}` });
      res.end();
      return;
    }
    const start = range ? range.start : 0;
    const end = range ? range.end : Math.max(st.size - 1, 0);
    res.writeHead(range ? 206 : 200, {
      ...headers,
      'Content-Length': end - start + 1,
      ...(range ? { 'Content-Range': `bytes ${start}-${end}/${st.size}` } : {}),
    });
    if (req.method === 'HEAD' || st.size === 0) {
      res.end();
      return;
    }
    const stream = createReadStream(abs, { start, end });
    stream.on('error', () => res.destroy());
    // 播放器拖动进度条时会放弃旧请求：连接一断就停止读盘
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  }
}
