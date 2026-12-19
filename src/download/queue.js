import fs from 'node:fs/promises';
import path from 'node:path';
import { NeedsAuthError } from '../auth/manager.js';
import { isUnderFolder } from '../config.js';
import { createDebouncedSaver, readJson, writeJsonAtomic } from '../store/jsonStore.js';
import { backoffMs, formatBytes, isAbort, looksLikeMd5, randomId } from '../util.js';
import { DownloadError } from './errors.js';
import { findDownloaded } from './downloaded.js';
import { FileDownload, PART_EXT } from './engine.js';
import { SpeedLimiter } from './limiter.js';
import { sanitizeRelDir } from './sanitize.js';
import { chooseTarget, finalNameFor } from './targets.js';

const DLINK_TTL_MS = 8 * 3600_000 - 5 * 60_000; // 官方 dlink 有效期 8 小时，留 5 分钟余量
const FILEMETAS_BATCH = 100; // 官方：filemetas 每次最多 100 个 fsid
const RETRY_HOLD_MS = 60_000;
const PROGRESS_SAVE_MS = 10_000;
const TASK_RETRY_BASE_MS = 5_000; // 任务级重试间隔：5 秒起指数退避
const TASK_RETRY_MAX_MS = 30 * 60_000; // 最长 30 分钟一次，直到成功或用户干预

/**
 * 任务失败后第 retries 次重试前等待多久（带抖动）。
 * 原地重试与排到队尾后的重试用同一条曲线：5 秒、10 秒、20 秒……封顶 30 分钟。
 */
function taskRetryDelayMs(retries) {
  return backoffMs(TASK_RETRY_BASE_MS, retries - 1, TASK_RETRY_MAX_MS);
}

/** 排队顺序：重试次数内的任务按添加时间（失败后尽快再轮到）；超过次数的排在所有任务之后。 */
function byQueueOrder(limit) {
  return (a, b) => Number(a.retries > limit) - Number(b.retries > limit) || a.createdAt - b.createdAt || a.id.localeCompare(b.id);
}

export function emptyProgress() {
  return { downloaded: 0, chunkSize: 0, chunkCount: 0, chunksDone: 0, inflight: [], bitmapHex: '', speed: 0 };
}

/** 给浏览器的任务信息：不含 dlink、最终地址与令牌。 */
export function toPublic(task) {
  const { dlink, finalUrl, finalUrlToken, tokenUsed, ...rest } = task;
  return rest;
}

function dirnameOf(pathname) {
  const i = pathname.lastIndexOf('/');
  return i > 0 ? pathname.slice(0, i) : '';
}

function hasValidDlink(task) {
  return !!task.dlink && Date.now() < (task.dlinkExpiresAt ?? 0);
}

/** 用户明确要求重新下载时，跳过类策略升级为另存，避免又被静默跳过；覆盖策略保持覆盖。 */
function effectivePolicy(task, policy) {
  if (task?.force && (policy === 'skip' || policy === 'skip-if-same')) return 'rename';
  return policy;
}

export function newTask(entry, rootLen) {
  return {
    id: randomId('t_'),
    fsId: String(entry.fsId ?? ''),
    path: entry.path,
    name: entry.name || entry.path.split('/').pop(),
    size: Number(entry.size) || 0,
    md5: entry.md5 ?? '',
    serverMtime: Number(entry.serverMtime) || 0,
    category: Number(entry.category) || 6,
    relDir: sanitizeRelDir(dirnameOf(entry.path).slice(rootLen)),
    status: 'queued',
    error: null,
    waitReason: null,
    reason: null,
    retries: 0, // 连续自动重试的次数；成功或用户手动继续/重试后清零
    retryAt: 0, // 最早可以再次开始的时间；0 表示不等待
    createdAt: Date.now(),
    startedAt: null,
    finishedAt: null,
    progress: emptyProgress(),
    dlink: entry.dlink ?? null,
    dlinkExpiresAt: entry.dlink ? Date.now() + DLINK_TTL_MS : 0,
    finalUrl: null,
    finalUrlToken: null,
    finalUrlExpiresAt: 0,
    tokenUsed: null,
    singleStream: false,
    md5Check: null,
    force: false, // 用户明确要求重新下载
    finalPath: null,
    partialPath: null,
    sidecarPath: null,
  };
}

export class TaskQueue {
  #engineCtx;

  constructor({ config, files, auth, log, emit, file, retryDelay = taskRetryDelayMs }) {
    this.config = config;
    this.files = files;
    this.auth = auth;
    this.log = log;
    this.emit = emit;
    this.file = file;
    this.retryDelay = retryDelay; // 测试里可替换为固定/极短的间隔
    this.speed = new SpeedLimiter();
    // 必须在 this.speed 等字段就绪之后再构建（类字段会在构造函数体之前初始化）
    this.#engineCtx = this.#makeEngineCtx();
    this.tasks = [];
    this.active = new Map(); // 任务 id → FileDownload
    this.runs = new Set();
    this.expansions = new Map();
    this.pausedAll = false;
    this.holdUntil = 0;
    this.holdReason = null;
    this.holdTimer = null;
    this.retryTimer = null;
    this.retryTimerAt = 0;
    this.saveTimer = null;
    this.tickScheduled = false;
    this.ticking = false;
    this.stopping = false;
    this.saver = createDebouncedSaver(
      () => this.#persist(),
      800,
      (err) => this.log.error(`保存任务列表失败：${err.message}`),
    );
  }

  #makeEngineCtx() {
    return {
      config: () => this.config,
      log: this.log,
      speed: this.speed,
      currentToken: async () => {
        const token = await this.auth.ensureFreshToken();
        if (!token) throw new NeedsAuthError();
        return token;
      },
      recoverToken: (tokenUsed) => this.auth.recover(tokenUsed),
      refreshDlink: async (task) => {
        const [meta] = await this.files.filemetas([task.fsId]);
        if (!meta?.dlink) {
          throw new DownloadError('无法获取下载地址（文件可能已被删除，或不在应用授权目录内）', 'fatal');
        }
        task.dlink = meta.dlink;
        task.dlinkExpiresAt = Date.now() + DLINK_TTL_MS;
        if (looksLikeMd5(meta.md5)) task.md5 = meta.md5;
      },
      chooseTarget: (dir, task) =>
        chooseTarget(dir, task.name, task.size, effectivePolicy(task, this.config.sameNamePolicy)),
      finalNameFor: (dir, base, size, planned, task) =>
        finalNameFor(dir, base, size, planned, effectivePolicy(task, this.config.sameNamePolicy)),
      progress: (task) => this.#onProgress(task),
    };
  }

  async load() {
    const data = await readJson(this.file, null).catch((err) => {
      this.log.warn(`读取任务列表失败：${err.message}`);
      return null;
    });
    this.tasks = Array.isArray(data?.tasks) ? data.tasks : [];
    for (const t of this.tasks) {
      if (!t.progress) t.progress = emptyProgress();
      // 旧版本保存的任务没有自动重试字段
      t.retries ??= 0;
      t.retryAt ??= 0;
      t.force ??= false;
      // 上次运行中被中断的任务：重新排队，引擎会按断点位图续传
      if (t.status === 'downloading') t.status = 'queued';
      t.partialPath = null;
      t.sidecarPath = null;
    }
    this.pausedAll = !!data?.pausedAll;
  }

  #persist() {
    return writeJsonAtomic(this.file, { pausedAll: this.pausedAll, savedAt: Date.now(), tasks: this.tasks });
  }

  /** 预检选中的条目哪些已在本地：只查本地状态，不调百度接口；文件夹只计数不展开。 */
  async precheck(items) {
    const list = (Array.isArray(items) ? items : [items]).filter((item) => item?.path);
    if (!list.length) throw Object.assign(new Error('没有选择任何文件'), { status: 400 });
    const root = this.config.appFolder;
    const results = [];
    let folders = 0;
    for (const item of list) {
      if (!isUnderFolder(item.path, root)) {
        throw Object.assign(new Error(`只能添加应用目录 ${root} 下的内容：${item.path}`), { status: 403 });
      }
      if (item.isdir) {
        folders += 1;
        continue;
      }
      const localPath = await findDownloaded({ tasks: this.tasks, config: this.config, entry: item });
      results.push({ fsId: String(item.fsId ?? ''), path: item.path, downloaded: !!localPath, localPath });
    }
    return { results, folders };
  }

  /** 添加文件或文件夹。文件夹在后台递归展开，不阻塞返回。 */
  async addItems(items, opts = {}) {
    const list = (Array.isArray(items) ? items : [items]).filter((item) => item?.path);
    if (!list.length) throw Object.assign(new Error('没有选择任何文件'), { status: 400 });
    const skipDownloaded = opts.skipDownloaded === true;
    const force = opts.force === true;
    if (skipDownloaded && force) {
      throw Object.assign(new Error('skipDownloaded 与 force 不能同时为 true'), { status: 400 });
    }
    const root = this.config.appFolder;
    let added = 0;
    let folders = 0;
    let duplicates = 0;
    let alreadyDownloaded = 0;
    for (const item of list) {
      // 只在用户授权的应用目录内工作，不尝试访问权限外目录
      if (!isUnderFolder(item.path, root)) throw new Error(`只能添加应用目录 ${root} 下的内容：${item.path}`);
      if (item.isdir) {
        folders += 1;
        this.#expandFolder(item.path, { skipDownloaded, force });
        continue;
      }
      const outcome = await this.#addFile(item, root.length, { skipDownloaded, force });
      if (outcome === 'added') added += 1;
      else if (outcome === 'downloaded') alreadyDownloaded += 1;
      else duplicates += 1;
    }
    this.#emitAll();
    this.saver.schedule();
    this.kick();
    return { added, folders, duplicates, alreadyDownloaded };
  }

  /** @returns {Promise<'added'|'duplicate'|'downloaded'>} */
  async #addFile(entry, rootLen, { skipDownloaded = false, force = false } = {}) {
    if (entry.isdir || !entry.path || entry.fsId == null) return 'duplicate';
    const fsId = String(entry.fsId);
    const existing = this.tasks.find((t) => t.fsId === fsId);
    if (existing && (existing.status === 'queued' || existing.status === 'downloading')) return 'duplicate';
    if (skipDownloaded) {
      const localPath = await findDownloaded({ tasks: this.tasks, config: this.config, entry });
      if (localPath) return 'downloaded';
    }
    if (existing) {
      // 已结束/失败/暂停的任务被重新添加：重新排队，由同名策略决定是否真的再下一遍
      Object.assign(existing, {
        status: 'queued',
        error: null,
        waitReason: null,
        reason: null,
        retries: 0,
        retryAt: 0,
        finishedAt: null,
        progress: emptyProgress(),
        md5Check: null,
        force,
        size: Number(entry.size) || existing.size,
        serverMtime: Number(entry.serverMtime) || existing.serverMtime,
        dlink: entry.dlink ?? existing.dlink,
        dlinkExpiresAt: entry.dlink ? Date.now() + DLINK_TTL_MS : 0,
        finalUrl: null,
        partialPath: null,
        sidecarPath: null,
      });
      return 'added';
    }
    const task = newTask(entry, rootLen);
    task.force = force;
    this.tasks.push(task);
    return 'added';
  }

  #expandFolder(folderPath, opts = {}) {
    const job = {
      id: randomId('j_'), path: folderPath, found: 0, added: 0, skippedDownloaded: 0,
      done: false, error: null, startedAt: Date.now(),
    };
    this.expansions.set(job.id, job);
    this.emit('expand', { ...job });
    this.log.info(`正在展开文件夹：${folderPath}`);
    (async () => {
      try {
        const rootLen = this.config.appFolder.length;
        for await (const entry of this.files.walk(folderPath)) {
          if (entry.isdir) continue;
          job.found += 1;
          const outcome = await this.#addFile(entry, rootLen, opts);
          if (outcome === 'added') job.added += 1;
          else if (outcome === 'downloaded') job.skippedDownloaded += 1;
          // 边展开边开跑，不必等整个文件夹列完
          if (job.found % 20 === 0) {
            this.emit('expand', { ...job });
            this.#emitAll();
            this.kick();
          }
        }
        const skippedNote = job.skippedDownloaded ? `，跳过 ${job.skippedDownloaded} 个已下载` : '';
        this.log.info(`文件夹展开完成：${folderPath}，共 ${job.found} 个文件，新增 ${job.added} 个任务${skippedNote}`);
      } catch (err) {
        job.error = err.message;
        this.log.error(`展开文件夹失败：${folderPath}：${err.message}`);
      } finally {
        job.done = true;
        job.finishedAt = Date.now();
        this.emit('expand', { ...job });
        this.#emitAll();
        this.saver.schedule();
        this.kick();
        const done = [...this.expansions.values()].filter((j) => j.done).sort((a, b) => a.startedAt - b.startedAt);
        for (const j of done.slice(0, Math.max(0, done.length - 20))) this.expansions.delete(j.id);
      }
    })();
    return job;
  }

  // ---------- 调度 ----------

  kick() {
    if (this.tickScheduled) return;
    this.tickScheduled = true;
    setImmediate(() => {
      this.tickScheduled = false;
      this.#tick().catch((err) => this.log.error(`任务调度出错：${err.message}`));
    });
  }

  /** 授权状态变化后调用：解除"等待授权"的挂起。 */
  releaseHold() {
    clearTimeout(this.holdTimer);
    this.holdTimer = null;
    if (this.holdUntil) {
      this.holdUntil = 0;
      this.holdReason = null;
      this.emit('stats', this.stats());
    }
    this.kick();
  }

  async #tick() {
    if (this.ticking || this.pausedAll || this.stopping) return;
    if (this.holdUntil) {
      this.#scheduleHold();
      return;
    }
    this.ticking = true;
    try {
      const limit = this.config.fileConcurrency;
      for (let guard = 0; guard < 200; guard += 1) {
        if (this.active.size >= limit) return;
        const waiting = this.tasks.filter((t) => t.status === 'queued');
        // 等待重试的任务：到点后再回来领取，期间不需要别的事件来触发调度
        this.#scheduleRetries(waiting);
        const now = Date.now();
        // 重试次数内的任务排在前面尽快再试；超过次数的排到最后，不挡住其它任务
        const due = waiting.filter((t) => t.retryAt <= now).sort(byQueueOrder(this.config.taskRetries));
        if (!due.length) return;

        const ready = due.filter(hasValidDlink);
        if (!ready.length) {
          // 没有现成 dlink：一次最多批量取 100 个，尽量少调接口
          try {
            await this.#fetchDlinks(due.slice(0, FILEMETAS_BATCH));
          } catch (err) {
            this.#hold(err);
            return;
          }
          continue;
        }
        for (const t of ready) {
          if (this.active.size >= limit) return;
          this.#start(t);
        }
      }
    } finally {
      this.ticking = false;
    }
  }

  /** 等待重试的任务里最早的一个到点时，唤醒一次调度。 */
  #scheduleRetries(waiting) {
    const now = Date.now();
    let next = 0;
    for (const t of waiting) {
      if (t.retryAt > now && (!next || t.retryAt < next)) next = t.retryAt;
    }
    if (!next) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
      this.retryTimerAt = 0;
      return;
    }
    // 已有定时器不晚于需要的时刻：让它到点后重新计算即可
    if (this.retryTimer && this.retryTimerAt <= next) return;
    clearTimeout(this.retryTimer);
    this.retryTimerAt = next;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.retryTimerAt = 0;
      this.kick();
    }, Math.min(next - now, 2 ** 31 - 1));
    this.retryTimer.unref?.();
  }

  async #fetchDlinks(batch) {
    const metas = await this.files.filemetas(batch.map((t) => t.fsId));
    const byId = new Map(metas.map((m) => [m.fsId, m]));
    let failed = 0;
    for (const t of batch) {
      const meta = byId.get(t.fsId);
      if (!meta?.dlink) {
        this.#fail(t, new DownloadError('无法获取下载地址（文件可能已被删除，或不在应用授权目录内）', 'fatal'));
        this.#emitTask(t);
        failed += 1;
        continue;
      }
      t.dlink = meta.dlink;
      t.dlinkExpiresAt = Date.now() + DLINK_TTL_MS;
      if (looksLikeMd5(meta.md5)) t.md5 = meta.md5;
    }
    // 这条路径不经过 #start 的收尾：状态变化要在这里推给界面并落盘
    if (failed) {
      this.emit('stats', this.stats());
      this.saver.schedule();
    }
  }

  #start(task) {
    task.status = 'downloading';
    task.error = null;
    task.waitReason = null;
    task.reason = null;
    task.startedAt ??= Date.now();
    task.finishedAt = null;
    const dl = new FileDownload(task, this.#engineCtx);
    this.active.set(task.id, dl);
    const resumed = task.progress.chunksDone ? `，续传已有 ${task.progress.chunksDone} 个分块` : '';
    this.log.info(`开始下载：${task.path}（${formatBytes(task.size)}${resumed}）`);
    this.#emitTask(task);
    const run = dl
      .run()
      .then(
        (result) => this.#finish(task, result),
        (err) => this.#fail(task, err),
      )
      .finally(() => {
        this.active.delete(task.id);
        this.runs.delete(run);
        task.progress.speed = 0;
        this.#emitTask(task);
        this.emit('stats', this.stats());
        this.saver.schedule();
        this.kick();
      });
    this.runs.add(run);
  }

  #finish(task, result) {
    task.status = result.status;
    task.reason = result.reason ?? null;
    task.error = null;
    task.waitReason = null;
    this.#resetRetries(task);
    task.finishedAt = Date.now();
    if (result.status === 'done') {
      const md5Note = task.md5Check === 'mismatch' ? '（MD5 与云端记录不一致，请自行确认）' : '';
      this.log.info(`下载完成：${task.path} → ${task.finalPath}${md5Note}`);
    } else {
      this.log.info(`已跳过：${task.path}（${result.reason}）`);
    }
    this.#emitTask(task);
    this.emit('stats', this.stats());
    this.saver.schedule();
  }

  #fail(task, err) {
    if (isAbort(err) || task.status === 'paused') return;
    if (err instanceof NeedsAuthError) {
      // 没有授权不算失败：留在队列里，等用户重新授权后自动继续
      task.status = 'queued';
      task.waitReason = '等待授权';
      this.#hold(err);
      this.#emitTask(task);
      return;
    }
    // 失败不终结任务：重新排队自动重试。重试次数之内尽快再试；超过次数后排到队尾，
    // 先把其它任务下完，再继续重试直到成功（间隔逐次加长，最长 30 分钟一次）
    const limit = this.config.taskRetries;
    task.retries = (task.retries ?? 0) + 1;
    task.status = 'queued';
    task.error = err.message;
    task.finishedAt = null;
    const delay = this.retryDelay(task.retries);
    task.retryAt = Date.now() + delay;
    if (task.retries > limit) {
      this.log.error(`下载失败：${task.path}：${err.message}；已失败 ${task.retries} 次，排到队尾，等其它任务完成后再试`);
    } else {
      const wait = Math.max(1, Math.round(delay / 1000));
      this.log.warn(`下载失败：${task.path}：${err.message}；${wait} 秒后自动重试（${task.retries}/${limit}）`);
    }
  }

  #resetRetries(task) {
    task.retries = 0;
    task.retryAt = 0;
  }

  /** 暂停领取新任务（冷却 / 等待授权 / 临时错误），已开始的任务不受影响。 */
  #hold(err) {
    if (err instanceof NeedsAuthError || err.kind === 'auth') {
      this.holdUntil = Number.POSITIVE_INFINITY;
    } else if (Number.isFinite(err.retryAt)) {
      this.holdUntil = err.retryAt;
    } else {
      this.holdUntil = Date.now() + RETRY_HOLD_MS;
    }
    if (this.holdReason !== err.message) {
      this.holdReason = err.message;
      this.log.warn(`暂不领取新任务：${err.message}`);
      this.emit('stats', this.stats());
    }
    this.#scheduleHold();
  }

  #scheduleHold() {
    clearTimeout(this.holdTimer);
    this.holdTimer = null;
    if (!Number.isFinite(this.holdUntil)) return;
    const wait = Math.min(Math.max(this.holdUntil - Date.now(), 0), 2 ** 31 - 1);
    this.holdTimer = setTimeout(() => {
      this.holdTimer = null;
      this.holdUntil = 0;
      this.holdReason = null;
      this.kick();
    }, wait);
    this.holdTimer.unref?.();
  }

  #onProgress(task) {
    this.emit('task', toPublic(task));
    this.emit('stats', this.stats());
    if (!this.saveTimer) {
      this.saveTimer = setTimeout(() => {
        this.saveTimer = null;
        this.saver.schedule();
      }, PROGRESS_SAVE_MS);
    }
  }

  // ---------- 用户操作 ----------

  action(id, action) {
    const task = this.tasks.find((t) => t.id === id);
    if (!task) throw Object.assign(new Error('任务不存在'), { status: 404 });
    const dl = this.active.get(id);
    switch (action) {
      case 'pause':
        if (task.status === 'downloading' || task.status === 'queued') {
          task.status = 'paused';
          dl?.abort();
        }
        break;
      case 'resume':
      case 'retry':
        if (task.status === 'paused' || task.status === 'failed') {
          task.status = 'queued';
          task.error = null;
          task.waitReason = null;
          task.finishedAt = null;
          // 用户主动继续/重试：重新计数，任务回到正常顺序，不再排在队尾
          this.#resetRetries(task);
        } else if (action === 'retry' && task.status === 'queued') {
          // 等待自动重试的任务：立即再试，不等退避时间，也不再排在队尾
          this.#resetRetries(task);
        }
        break;
      case 'remove': {
        dl?.abort();
        this.tasks = this.tasks.filter((t) => t !== task);
        if (task.status !== 'done' && task.status !== 'skipped') this.#removePartial(task);
        this.emit('task', { id, removed: true });
        this.emit('stats', this.stats());
        this.saver.schedule();
        return null;
      }
      default:
        throw Object.assign(new Error('未知操作'), { status: 400 });
    }
    this.#emitTask(task);
    this.emit('stats', this.stats());
    this.saver.schedule();
    this.kick();
    return toPublic(task);
  }

  actionAll(action) {
    let changed = 0;
    switch (action) {
      case 'pauseAll':
        this.pausedAll = true;
        for (const t of this.tasks) {
          if (t.status === 'downloading' || t.status === 'queued') {
            t.status = 'paused';
            this.active.get(t.id)?.abort();
            changed += 1;
          }
        }
        break;
      case 'resumeAll':
        this.pausedAll = false;
        for (const t of this.tasks) {
          if (t.status === 'paused') {
            t.status = 'queued';
            this.#resetRetries(t);
            changed += 1;
          }
        }
        break;
      case 'clearFinished': {
        const before = this.tasks.length;
        this.tasks = this.tasks.filter((t) => t.status !== 'done' && t.status !== 'skipped');
        changed = before - this.tasks.length;
        break;
      }
      default:
        throw Object.assign(new Error('未知操作'), { status: 400 });
    }
    this.#emitAll();
    this.emit('stats', this.stats());
    this.saver.schedule();
    this.kick();
    return { changed };
  }

  /** 只删除本工具生成的半成品文件和断点文件。 */
  async #removePartial(task) {
    if (!task.finalPath) return;
    await Promise.all([
      fs.rm(task.finalPath + PART_EXT, { force: true }),
      fs.rm(task.finalPath + PART_EXT + '.json', { force: true }),
    ]).catch((err) => this.log.warn(`清理半成品文件失败：${err.message}`));
  }

  /**
   * 本地文件操作前的占用检查：有没有任务正在往这个路径（或这个目录之下）写数据。
   * 下载中的半成品文件即使被删掉，任务也还在往里写、最后收尾必然失败，所以必须拦住。
   * 返回对应的任务（公开信息），没有占用返回 null。
   */
  busyAt(absPath) {
    const norm = (p) => {
      const n = path.normalize(p);
      return process.platform === 'win32' ? n.toLowerCase() : n;
    };
    const target = norm(absPath);
    for (const dl of this.active.values()) {
      const t = dl.task;
      for (const p of [t.partialPath, t.sidecarPath, t.finalPath]) {
        if (p && (norm(p) === target || norm(p).startsWith(target + path.sep))) return toPublic(t);
      }
    }
    return null;
  }

  stats() {
    let speed = 0;
    let active = 0;
    let queued = 0;
    let paused = 0;
    let done = 0;
    let failed = 0;
    let retrying = 0; // 失败后正在等待自动重试的任务
    let skipped = 0;
    let bytesDone = 0;
    let bytesTotal = 0;
    for (const t of this.tasks) {
      switch (t.status) {
        case 'downloading':
          active += 1;
          speed += t.progress?.speed || 0;
          break;
        case 'queued':
          queued += 1;
          // 等待授权的任务不算：它卡在授权上，而不是重试上
          if (t.retries > 0 && !t.waitReason) retrying += 1;
          break;
        case 'paused':
          paused += 1;
          break;
        case 'done':
          done += 1;
          break;
        case 'failed':
          failed += 1;
          break;
        case 'skipped':
          skipped += 1;
          break;
        default:
          break;
      }
      bytesTotal += t.size || 0;
      bytesDone += Math.min(t.progress?.downloaded || 0, t.size || 0);
    }
    return {
      speed,
      active,
      queued,
      paused,
      done,
      failed,
      retrying,
      skipped,
      bytesDone,
      bytesTotal,
      pausedAll: this.pausedAll,
      holdUntil: Number.isFinite(this.holdUntil) && this.holdUntil ? this.holdUntil : null,
      holding: !!this.holdUntil,
      holdReason: this.holdReason,
    };
  }

  publicExpansions() {
    return [...this.expansions.values()].map((j) => ({ ...j }));
  }

  #emitTask(task) {
    this.emit('task', toPublic(task));
  }

  #emitAll() {
    this.emit('tasks', this.tasks.map(toPublic));
  }

  async stop() {
    this.stopping = true;
    clearTimeout(this.holdTimer);
    clearTimeout(this.retryTimer);
    clearTimeout(this.saveTimer);
    for (const dl of this.active.values()) dl.abort();
    await Promise.allSettled([...this.runs]);
    await this.saver.flush();
  }
}
