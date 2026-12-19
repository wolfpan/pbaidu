import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { readJson, writeJsonAtomic } from '../store/jsonStore.js';
import { abortError, backoffMs, formatBytes, isAbort, looksLikeMd5, parseContentRange, sleep } from '../util.js';
import { DownloadError, RangeIgnoredError, classifyException, classifyHttpError, parseJsonError } from './errors.js';
import { httpGet, readBody } from './http.js';
import { bitmapToHex, chunkLength, chunkRange, hexToBitmap, planChunks } from './planner.js';
import { sanitizeRelDir } from './sanitize.js';

export const PART_EXT = '.pbpart';
const WRITE_FLUSH = 1024 * 1024; // 攒够 1 MiB 再写盘，减少 fs.write 次数
const FINAL_URL_TTL_MS = 60 * 60_000; // 解析出的最终地址复用 1 小时，之后回到 dlink 重新解析
const PROGRESS_INTERVAL_MS = 400;
const DISK_MARGIN = 64 * 1024 * 1024;
const MAX_RESOLVE_ATTEMPTS = 5;
const RECOVER_KINDS = new Set(['auth', 'link-expired', 'final-url']);
// 断流但本次已经收到字节：稍等一下就从断点续传，不必退避很久
const RESUME_RETRY_MS = 300;
// 单块总尝试上限：防止"每次只给一点字节就断"的连接把一块拖成死循环
const MAX_CHUNK_ATTEMPTS = 400;
// 块内续传进度的落盘节流（暂停/重启后能从块中间接着下）
const CHUNK_STATE_SAVE_MS = 3000;

/**
 * 单个文件的分块并发下载。
 * ctx 提供：config()、log、speed（限速器）、currentToken()、recoverToken(tokenUsed)、
 *          refreshDlink(task)、chooseTarget(dir, task)、finalNameFor(dir, base, size, planned, task)、progress(task)
 */
export class FileDownload {
  constructor(task, ctx) {
    this.task = task;
    this.ctx = ctx;
    this.ctrl = new AbortController(); // 外部：暂停 / 取消
    this.stop = new AbortController(); // 内部：某个分块遇到致命错误时让其它分块尽快停下
    this.signal = AbortSignal.any([this.ctrl.signal, this.stop.signal]);
    this.fh = null;
    this.plan = { chunkSize: 0, count: 0 };
    this.bitmap = new Uint8Array(0);
    this.bitmapHex = '';
    this.doneCount = 0;
    this.doneBytes = 0;
    this.nextIndex = 0;
    this.inflight = new Map(); // 分块序号 → 已收到但尚未落盘的字节数
    // 分块序号 → 块内已落盘的字节边界。断流后从这里续传；落盘后在重启时也能接着下
    this.resume = new Map();
    this.lastStateSaveAt = 0;
    this.resolving = null;
    this.fatal = null;
    this.rangeIgnored = false;
    this.done = false;
    this.speed = 0;
    this.lastProgressAt = 0;
    this.lastSampleAt = 0;
    this.lastSampleBytes = 0;
    this.saveChain = Promise.resolve();
  }

  abort() {
    this.ctrl.abort();
  }

  /** @returns {Promise<{status: 'done'|'skipped', reason?: string}>} */
  async run() {
    const t = this.task;
    const cfg = this.ctx.config();
    const dir = path.join(cfg.downloadDir, sanitizeRelDir(t.relDir));
    await fs.mkdir(dir, { recursive: true });
    t.partialPath = null;
    t.sidecarPath = null;

    const target = await this.ctx.chooseTarget(dir, t);
    if (target.skip) {
      t.finalPath = target.existingPath;
      return { status: 'skipped', reason: target.reason };
    }
    t.finalPath = target.path;
    t.partialPath = target.path + PART_EXT;
    t.sidecarPath = target.path + PART_EXT + '.json';

    await this.#loadState();
    this.#publish(true);
    // size 为 0，或上次所有分块已完成只差收尾
    if (t.size === 0 || this.doneCount >= this.plan.count) return this.#finalize();

    await this.#checkDisk(dir, t.size - this.doneBytes);
    try {
      this.fh = await openPartial(t.partialPath);
      if ((await this.fh.stat()).size !== t.size) await this.fh.truncate(t.size);
      this.#saveState();
      await this.#download();
      if (this.ctrl.signal.aborted) throw abortError();
      return await this.#finalize();
    } finally {
      await this.fh?.close().catch(() => {});
      this.fh = null;
      // 没有正常收尾（暂停 / 失败）：把块内续传进度落盘，下次从块中间接着下
      if (!this.done) this.#saveState();
      // 断点位图是异步串行落盘的：返回前等它写完，暂停后立刻续传才不会重下已完成的分块
      await this.saveChain;
    }
  }

  async #download() {
    const target = await this.#resolveTarget();
    if (this.ctrl.signal.aborted) throw abortError();
    if (target.single) return this.#runSingle(target.url);
    await this.#runWorkers(target.url);
    if (this.ctrl.signal.aborted) throw abortError();
    if (this.fatal) throw this.fatal;
    // 探测时支持 Range、正式分块时却不支持：切到单连接
    if (this.rangeIgnored) {
      this.ctx.log?.warn?.(`「${this.task.name}」服务器未按 Range 返回分块，改为单连接下载`);
      this.#resetStop();
      return this.#runSingle(target.url);
    }
    if (this.doneCount < this.plan.count) throw new DownloadError('下载中断：有分块未完成', 'network');
  }

  #resetStop() {
    this.stop = new AbortController();
    this.signal = AbortSignal.any([this.ctrl.signal, this.stop.signal]);
    this.rangeIgnored = false;
  }

  // ---------- 多连接分块 ----------

  async #runWorkers(url) {
    const workers = Math.max(1, Math.min(this.ctx.config().chunkConcurrency, this.plan.count - this.doneCount));
    await Promise.allSettled(Array.from({ length: workers }, () => this.#worker(url)));
  }

  async #worker(url) {
    while (!this.signal.aborted) {
      const index = this.#takeNext();
      if (index < 0) return;
      try {
        await this.#fetchChunk(url, index);
      } catch (err) {
        this.inflight.delete(index);
        if (this.ctrl.signal.aborted) return;
        if (err instanceof RangeIgnoredError) {
          this.rangeIgnored = true;
        } else if (!this.fatal) {
          this.fatal = err;
        }
        this.stop.abort();
        return;
      }
    }
  }

  #takeNext() {
    while (this.nextIndex < this.plan.count && this.bitmap[this.nextIndex] === 1) this.nextIndex += 1;
    if (this.nextIndex >= this.plan.count) return -1;
    const index = this.nextIndex;
    this.nextIndex += 1;
    this.inflight.set(index, 0);
    return index;
  }

  async #fetchChunk(url, index) {
    const t = this.task;
    const retries = this.ctx.config().chunkRetries;
    const { start, end } = chunkRange(index, t.size, this.plan.chunkSize);
    // 块内续传：state.pos 是这块已经落盘的字节边界。断流后从 pos 继续请求剩余部分，
    // 而不是把整块从头重下——慢速账号下每次断流都会白白扔掉几十秒的流量。
    const state = { pos: this.#resumeFrom(index, start, end) };
    let current = url;
    let stalls = 0; // 连续"一个字节都没收到"的次数，只有它才消耗重试额度
    let attempts = 0;
    for (;;) {
      attempts += 1;
      const before = state.pos;
      try {
        await this.#streamRange(current, index, state, start, end);
        this.#markDone(index);
        return;
      } catch (err) {
        if (this.ctrl.signal.aborted) throw abortError();
        const e = classifyException(err);
        if (e.kind === 'fatal' || e.kind === 'range-ignored') throw e;
        const gained = state.pos - before;
        stalls = gained > 0 ? 0 : stalls + 1;
        // 有进展就不算进重试额度（否则一块 8 MB 在慢速链路上必死），但给一个总次数上限兜底；
        // 用户把分块重试设成 0 时仍然是一次都不重试
        if (retries <= 0 || stalls > retries || attempts >= MAX_CHUNK_ATTEMPTS) throw e;
        const base = e.kind === 'throttle' ? 30_000 : gained > 0 ? RESUME_RETRY_MS : 2000;
        const wait = gained > 0 ? backoffMs(base, 0) : backoffMs(base, stalls - 1);
        const done = formatBytes(state.pos - start);
        const total = formatBytes(end + 1 - start);
        this.ctx.log?.warn?.(
          gained > 0
            ? `「${t.name}」分块 ${index + 1}/${this.plan.count} 中断（${e.message}，已收 ${done}/${total}），${formatWait(wait)}后从断点续传`
            : `「${t.name}」分块 ${index + 1}/${this.plan.count} 失败（${e.message}），${formatWait(wait)}后重试（${stalls}/${retries}）`,
        );
        await this.#pause(wait, this.signal);
        if (e.kind === 'auth') await this.ctx.recoverToken(t.tokenUsed);
        if (e.kind === 'link-expired') t.dlink = null;
        if (e.kind === 'final-url') t.finalUrl = null;
        if (RECOVER_KINDS.has(e.kind)) {
          const target = await this.#resolveTarget();
          if (target.single) throw new RangeIgnoredError();
          current = target.url;
        }
      }
    }
  }

  /** 取这一块可续传的起点：只认落在本块范围之内的偏移。 */
  #resumeFrom(index, start, end) {
    const saved = this.resume.get(index);
    if (Number.isInteger(saved) && saved > start && saved <= end) return saved;
    return start;
  }

  /**
   * 请求 [state.pos, end] 这一段并落盘，把已收到的字节数写进 state.pos。
   * 断流时先把收到但还没落盘的部分刷下去，再抛错，让调用方从新位置续传。
   */
  async #streamRange(url, index, state, chunkStart, end) {
    const start = state.pos; // 首次是块首，之后是上次断流的续传点
    let r;
    try {
      r = await httpGet(url, { headers: { Range: `bytes=${start}-${end}` }, signal: this.signal });
    } catch (err) {
      throw classifyException(err);
    }
    if (r.status !== 206) {
      const body = await readBody(r.res, 16 * 1024);
      if (r.status === 200 && !parseJsonError(body)) throw new RangeIgnoredError();
      throw classifyHttpError(r.status, body);
    }
    const range = parseContentRange(r.headers['content-range']);
    if (!range || range.start !== start || range.end !== end) {
      r.res.destroy();
      throw new DownloadError('服务器返回的分块范围与请求不一致', 'network');
    }

    let buffered = 0;
    const bufs = [];
    const flush = async () => {
      if (!bufs.length) return;
      await this.fh.writev(bufs, state.pos);
      state.pos += buffered;
      bufs.length = 0;
      buffered = 0;
      this.resume.set(index, state.pos);
      // 节流落盘：暂停或重启后能从块中间接着下，而不必重下整块
      if (Date.now() - this.lastStateSaveAt >= CHUNK_STATE_SAVE_MS) {
        this.lastStateSaveAt = Date.now();
        this.#saveState();
      }
    };
    try {
      for await (const chunk of r.res) {
        await this.ctx.speed.acquire(chunk.length, this.signal);
        bufs.push(chunk);
        buffered += chunk.length;
        // 进度按"这块已落盘 + 已收到"计：断流续传后数字不会往回跳
        this.inflight.set(index, state.pos - chunkStart + buffered);
        this.#publish();
        if (buffered >= WRITE_FLUSH) await flush();
      }
      await flush();
    } catch (err) {
      await flush().catch(() => {});
      throw classifyException(err);
    }
    if (state.pos !== end + 1) {
      throw new DownloadError(
        `连接中断：分块只收到 ${state.pos - chunkStart} / ${end + 1 - chunkStart} 字节`,
        'network',
      );
    }
  }

  // ---------- 单连接（服务器不支持 Range 时） ----------

  async #runSingle(url) {
    const t = this.task;
    const retries = this.ctx.config().chunkRetries;
    this.plan = { chunkSize: t.size, count: 1 };
    this.bitmap = new Uint8Array(1);
    this.bitmapHex = '';
    this.resume.clear();
    this.doneCount = 0;
    this.doneBytes = 0;
    this.nextIndex = 0;
    t.singleStream = true;
    await this.fh.truncate(t.size);

    for (let attempt = 0; ; attempt += 1) {
      let r;
      try {
        r = await httpGet(url, { signal: this.signal });
      } catch (err) {
        throw classifyException(err);
      }
      if (r.status !== 200) throw classifyHttpError(r.status, await readBody(r.res, 16 * 1024));

      let pos = 0;
      let received = 0;
      const bufs = [];
      let buffered = 0;
      this.inflight.set(0, 0);
      const flush = async () => {
        if (!bufs.length) return;
        await this.fh.writev(bufs, pos);
        pos += buffered;
        bufs.length = 0;
        buffered = 0;
      };
      try {
        for await (const chunk of r.res) {
          await this.ctx.speed.acquire(chunk.length, this.signal);
          bufs.push(chunk);
          buffered += chunk.length;
          received += chunk.length;
          this.inflight.set(0, received);
          this.#publish();
          if (buffered >= WRITE_FLUSH) await flush();
        }
        await flush();
      } catch (err) {
        this.inflight.delete(0);
        throw classifyException(err);
      }
      this.inflight.delete(0);

      if (pos === t.size) {
        this.#markDone(0);
        return;
      }
      // 单流无法续传，只能从头重来
      if (attempt >= retries) {
        throw new DownloadError(`连接中断：只收到 ${formatBytes(pos)} / ${formatBytes(t.size)}，且服务器不支持断点续传`, 'network');
      }
      const wait = backoffMs(2000, attempt);
      this.ctx.log?.warn?.(`「${t.name}」单连接下载中断（${formatBytes(pos)} / ${formatBytes(t.size)}），${Math.round(wait / 1000)} 秒后从头重试`);
      await this.#pause(wait, this.signal);
    }
  }

  /** 退避等待；测试里可替换为立即返回。 */
  #pause(ms, signal) {
    return (this.ctx.sleep ?? sleep)(ms, signal);
  }

  // ---------- 下载地址 ----------

  /** 多个分块同时发现地址失效时，只解析一次。 */
  #resolveTarget() {
    if (!this.resolving) {
      this.resolving = this.#doResolve().finally(() => {
        this.resolving = null;
      });
    }
    return this.resolving;
  }

  async #doResolve() {
    const t = this.task;
    for (let attempt = 0; attempt < MAX_RESOLVE_ATTEMPTS; attempt += 1) {
      if (this.ctrl.signal.aborted) throw abortError();
      if (!t.dlink || Date.now() >= (t.dlinkExpiresAt ?? 0)) await this.ctx.refreshDlink(t);
      if (!t.dlink) throw new DownloadError('无法获取下载地址（文件可能已被删除，或不在应用授权目录内）', 'fatal');
      const token = await this.ctx.currentToken();
      t.tokenUsed = token;
      // 官方：使用 dlink 时必须拼接 &access_token=…，并携带 User-Agent: pan.baidu.com
      const entry = withToken(t.dlink, token);
      const cached = t.finalUrl && t.finalUrlToken === token && Date.now() < (t.finalUrlExpiresAt ?? 0);
      try {
        const probe = await this.#probe(cached ? t.finalUrl : entry);
        t.finalUrl = probe.url;
        t.finalUrlToken = token;
        t.finalUrlExpiresAt = Date.now() + FINAL_URL_TTL_MS;
        return { url: probe.url, single: probe.single };
      } catch (err) {
        if (this.ctrl.signal.aborted) throw abortError();
        const e = classifyException(err);
        if (cached && e.kind !== 'auth') {
          t.finalUrl = null;
          continue;
        }
        if (e.kind === 'link-expired') {
          t.dlink = null;
          continue;
        }
        if (e.kind === 'auth') {
          await this.ctx.recoverToken(token);
          continue;
        }
        if (e.kind === 'size-mismatch') {
          await this.#adoptSize(e.total);
          continue;
        }
        if (e.kind === 'network' || e.kind === 'throttle') {
          await this.#pause(backoffMs(3000, attempt), this.signal);
          continue;
        }
        throw e;
      }
    }
    throw new DownloadError('多次尝试后仍拿不到可用的下载地址', 'fatal');
  }

  /** 用 1 字节的 Range 请求解析 302、确认服务器支持 Range 并核对文件大小。 */
  async #probe(url) {
    const t = this.task;
    let r;
    try {
      r = await httpGet(url, { headers: { Range: 'bytes=0-0' }, signal: this.signal });
    } catch (err) {
      throw classifyException(err);
    }
    if (r.status === 206 || r.status === 200) {
      let total = null;
      let single = false;
      if (r.status === 206) {
        total = parseContentRange(r.headers['content-range'])?.total ?? null;
      } else {
        // 200 可能是"不支持 Range"，也可能是百度用 HTTP 200 返回的错误 JSON
        const body = await readBody(r.res, 8 * 1024);
        const error = parseJsonError(body);
        if (error) throw classifyHttpError(200, body);
        total = Number(r.headers['content-length']) || null;
        single = true;
      }
      r.res.destroy();
      if (total != null && total !== t.size) {
        throw new DownloadError(`云端文件大小（${formatBytes(total)}）与列表记录（${formatBytes(t.size)}）不一致`, 'size-mismatch', { total });
      }
      return { url: r.url, single };
    }
    throw classifyHttpError(r.status, await readBody(r.res, 16 * 1024));
  }

  async #adoptSize(total) {
    const t = this.task;
    if (this.doneCount > 0 || this.inflight.size > 0) {
      throw new DownloadError(
        `云端文件大小（${formatBytes(total)}）与添加任务时（${formatBytes(t.size)}）不一致，且已有下载进度；请删除任务后重新添加`,
        'fatal',
      );
    }
    this.ctx.log?.warn?.(`「${t.name}」云端大小 ${formatBytes(total)} 与列表记录 ${formatBytes(t.size)} 不一致，以云端为准`);
    t.size = total;
    this.plan = planChunks(total, this.ctx.config().chunkSizeMB * 1024 * 1024);
    this.bitmap = new Uint8Array(this.plan.count);
    this.bitmapHex = '';
    this.resume.clear();
    this.doneCount = 0;
    this.doneBytes = 0;
    this.nextIndex = 0;
    if (this.fh) await this.fh.truncate(total);
    this.#saveState();
  }

  // ---------- 状态、收尾 ----------

  async #loadState() {
    const t = this.task;
    this.plan = planChunks(t.size, this.ctx.config().chunkSizeMB * 1024 * 1024);
    this.bitmap = new Uint8Array(this.plan.count);
    const [sidecar, st] = await Promise.all([
      readJson(t.sidecarPath, null).catch(() => null),
      fs.stat(t.partialPath).catch(() => null),
    ]);
    const reusable =
      (sidecar?.v === 1 || sidecar?.v === 2) &&
      String(sidecar.fsId) === String(t.fsId) &&
      sidecar.size === t.size &&
      sidecar.count === this.plan.count &&
      sidecar.chunkSize === this.plan.chunkSize &&
      st?.isFile() &&
      st.size === t.size;
    if (reusable) {
      this.bitmap = hexToBitmap(sidecar.bitmapHex, this.plan.count);
      // v2 起记录每块已落盘的字节边界：重启后从块中间接着下，而不是整块重来
      if (sidecar.v === 2 && Array.isArray(sidecar.partial)) {
        for (const entry of sidecar.partial) {
          if (!Array.isArray(entry) || entry.length !== 2) continue;
          const [index, pos] = entry;
          if (!Number.isInteger(index) || !Number.isInteger(pos)) continue;
          if (index < 0 || index >= this.plan.count || this.bitmap[index]) continue;
          const { start, end } = chunkRange(index, t.size, this.plan.chunkSize);
          if (pos > start && pos <= end) this.resume.set(index, pos);
          // 上次其实已经把这整块写完，只是没来得及标记位图：直接当完成，不必重下
          else if (pos === end + 1) this.bitmap[index] = 1;
        }
      }
    } else {
      // 断点信息与任务不匹配，或半成品文件缺失：从头开始，避免把空洞当成已完成数据
      await Promise.all([fs.rm(t.partialPath, { force: true }), fs.rm(t.sidecarPath, { force: true })]);
    }
    for (let i = 0; i < this.plan.count; i += 1) {
      if (this.bitmap[i]) {
        this.doneCount += 1;
        this.doneBytes += chunkLength(i, t.size, this.plan.chunkSize);
      }
    }
    this.bitmapHex = bitmapToHex(this.bitmap);
    this.nextIndex = this.bitmap.indexOf(0);
    if (this.nextIndex < 0) this.nextIndex = this.plan.count;
  }

  #markDone(index) {
    this.bitmap[index] = 1;
    this.doneCount += 1;
    this.doneBytes += chunkLength(index, this.task.size, this.plan.chunkSize);
    this.inflight.delete(index);
    this.resume.delete(index);
    this.bitmapHex = bitmapToHex(this.bitmap);
    this.#saveState();
    this.#publish(true);
  }

  /** 串行保存断点位图与块内续传点；每次写入的都是执行时刻的最新状态，保证文件内容单调前进。 */
  #saveState() {
    const t = this.task;
    const partial = [];
    for (const [index, pos] of this.resume) {
      if (!this.bitmap[index]) partial.push([index, pos]);
    }
    const snapshot = {
      v: 2,
      fsId: t.fsId,
      size: t.size,
      chunkSize: this.plan.chunkSize,
      count: this.plan.count,
      bitmapHex: this.bitmapHex,
      partial,
      updatedAt: Date.now(),
    };
    this.saveChain = this.saveChain
      .then(() => writeJsonAtomic(t.sidecarPath, snapshot))
      .catch((err) => this.ctx.log?.warn?.(`保存断点信息失败：${err.message}`));
  }

  #publish(force = false) {
    const now = Date.now();
    if (!force && now - this.lastProgressAt < PROGRESS_INTERVAL_MS) return;
    this.lastProgressAt = now;
    let inflight = 0;
    for (const n of this.inflight.values()) inflight += n;
    const downloaded = this.doneBytes + inflight;
    const dt = (now - this.lastSampleAt) / 1000;
    if (this.lastSampleAt && dt > 0.15) {
      const instant = (downloaded - this.lastSampleBytes) / dt;
      this.speed = this.speed ? this.speed * 0.6 + instant * 0.4 : instant;
      this.lastSampleAt = now;
      this.lastSampleBytes = downloaded;
    } else if (!this.lastSampleAt) {
      this.lastSampleAt = now;
      this.lastSampleBytes = downloaded;
    }
    this.task.progress = {
      downloaded,
      chunkSize: this.plan.chunkSize,
      chunkCount: this.plan.count,
      chunksDone: this.doneCount,
      inflight: [...this.inflight.keys()],
      bitmapHex: this.bitmapHex,
      speed: Math.max(0, Math.round(this.speed || 0)),
    };
    this.ctx.progress?.(this.task);
  }

  async #checkDisk(dir, need) {
    if (need <= 0) return;
    const s = await fs.statfs(dir).catch(() => null);
    if (!s) return;
    const free = s.bavail * s.bsize;
    if (free < need + DISK_MARGIN) {
      throw new DownloadError(`磁盘空间不足：还需要 ${formatBytes(need)}，剩余 ${formatBytes(free)}`, 'fatal');
    }
  }

  async #finalize() {
    const t = this.task;
    const cfg = this.ctx.config();
    // 先等位图写完，否则收尾之后可能又被迟到的写入重新生成断点文件
    await this.saveChain;
    if (this.fh) {
      await this.fh.sync().catch(() => {});
      await this.fh.close().catch(() => {});
      this.fh = null;
    } else if (t.size === 0) {
      await fs.writeFile(t.partialPath, '');
    }
    const st = await fs.stat(t.partialPath);
    if (st.size !== t.size) {
      throw new DownloadError(`文件大小校验失败：期望 ${formatBytes(t.size)}，实际 ${formatBytes(st.size)}`, 'fatal');
    }

    // 官方 FAQ 说明接口返回的 MD5 与文件实际 MD5 可能不一致（产品策略），所以只提示不判失败
    if (cfg.verifyMd5 && looksLikeMd5(t.md5)) {
      const actual = await md5File(t.partialPath);
      t.md5Check = actual === t.md5.toLowerCase() ? 'ok' : 'mismatch';
      if (t.md5Check === 'mismatch') this.ctx.log?.warn?.(`「${t.name}」MD5 与云端记录不一致，请自行确认文件是否完好`);
    }

    if (t.serverMtime > 0) await fs.utimes(t.partialPath, t.serverMtime, t.serverMtime).catch(() => {});
    const dir = path.dirname(t.partialPath);
    const base = path.basename(t.partialPath, PART_EXT);
    const final = await this.ctx.finalNameFor(dir, base, t.size, t.finalPath, t);
    if (final.skip) {
      await Promise.all([fs.rm(t.partialPath, { force: true }), fs.rm(t.sidecarPath, { force: true })]);
      t.finalPath = final.existingPath;
      this.done = true;
      return { status: 'skipped', reason: final.reason };
    }
    await fs.rename(t.partialPath, final.path);
    await fs.rm(t.sidecarPath, { force: true }).catch(() => {});
    t.finalPath = final.path;
    this.done = true;
    t.progress = { ...t.progress, downloaded: t.size, chunksDone: this.plan.count, inflight: [], speed: 0 };
    return { status: 'done' };
  }
}

/** 退避时长的中文描述：续传是亚秒级等待，别显示成"0 秒"。 */
function formatWait(ms) {
  return ms < 1000 ? `${Math.max(1, Math.round(ms))} 毫秒` : `${Math.round(ms / 1000)} 秒`;
}

/** 官方要求 dlink 后必须拼接 access_token；这里在每次请求时才拼接，刷新令牌后旧 dlink 仍可用。 */
function withToken(dlink, token) {
  return `${dlink}${dlink.includes('?') ? '&' : '?'}access_token=${encodeURIComponent(token)}`;
}

async function openPartial(file) {
  try {
    return await fs.open(file, 'r+');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return fs.open(file, 'w+');
  }
}

async function md5File(file) {
  const hash = createHash('md5');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
