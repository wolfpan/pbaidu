const LIST_PAGE = 1000; // 官方建议 limit 不超过 1000
const LIST_MAX = 50_000;
const WALK_PAGE = 1000;

/** 把接口返回的条目整理成统一结构；fsId 保持字符串，避免 uint64 丢精度。 */
export function normalizeEntry(e = {}) {
  const rawPath = String(e.path ?? '');
  const name = String(e.server_filename ?? e.filename ?? rawPath.split('/').pop() ?? '');
  return {
    fsId: e.fs_id != null ? String(e.fs_id) : null,
    path: rawPath,
    name,
    isdir: Number(e.isdir) === 1,
    size: Number(e.size ?? 0),
    md5: typeof e.md5 === 'string' ? e.md5 : '',
    serverMtime: Number(e.server_mtime ?? e.local_mtime ?? 0),
    serverCtime: Number(e.server_ctime ?? e.local_ctime ?? 0),
    category: Number(e.category ?? 6),
    // 官方提示 dlink 注意 unicode 解码处理
    dlink: typeof e.dlink === 'string' ? e.dlink.replace(/\\u0026/g, '&') : undefined,
  };
}

export class PanFiles {
  constructor({ client, cache, log }) {
    this.client = client;
    this.cache = cache;
    this.log = log;
  }

  async uinfo() {
    return this.client.request('/xpan/nas', { params: { method: 'uinfo', vip_version: 'v2' } });
  }

  /**
   * 列出目录（分页取完），结果进缓存。
   * 传入 meta 对象时回填 { cached, fetchedAt }，供界面提示列表的新鲜度。
   */
  async list(dir, { refresh = false, meta } = {}) {
    const key = `list|${dir}`;
    if (!refresh) {
      const hit = this.cache?.get(key);
      if (hit) {
        if (meta) {
          meta.cached = true;
          meta.fetchedAt = this.cache.savedAt(key);
        }
        return hit;
      }
    }
    const out = [];
    let start = 0;
    for (;;) {
      const data = await this.client.request('/xpan/file', {
        params: { method: 'list', dir, start, limit: LIST_PAGE, order: 'name', desc: 0 },
      });
      const page = (data.list ?? []).map(normalizeEntry);
      out.push(...page);
      if (page.length < LIST_PAGE || start + LIST_PAGE >= LIST_MAX) break;
      start += LIST_PAGE;
    }
    this.cache?.set(key, out);
    if (meta) {
      meta.cached = false;
      meta.fetchedAt = Date.now();
    }
    return out;
  }

  /** 递归列出目录下所有条目（含子目录中的文件）。 */
  walk(folder) {
    return this.#walk(folder);
  }

  /**
   * 文件夹展开优先用 listall（一次 1000 条，调用次数最少），但它官方只支持 /apps/{appname}；
   * 其它错误时回退到逐层 list。频控/冷却/授权类错误直接抛出，不回退。
   */
  async *#walk(folder) {
    try {
      yield* this.#listall(folder);
      return;
    } catch (err) {
      const kind = err.kind ?? '';
      if (err.name === 'NeedsAuthError' || ['cooldown', 'throttle', 'auth', 'network'].includes(kind)) throw err;
      this.log?.warn?.(`递归列出 ${folder} 失败（${err.message}），改为逐层列出`);
    }
    yield* this.#walkList(folder);
  }

  async *#listall(folder) {
    let start = 0;
    for (;;) {
      const data = await this.client.request('/xpan/multimedia', {
        params: { method: 'listall', path: folder, recursion: 1, limit: WALK_PAGE, start, order: 'name', desc: 0 },
        kind: 'listall',
      });
      for (const e of data.list ?? []) yield normalizeEntry(e);
      // 官方要求 has_more=1 时用返回的 cursor 作为下一次的 start，不要自己累加
      if (Number(data.has_more) !== 1 || data.cursor == null) return;
      const next = Number(data.cursor);
      if (!Number.isFinite(next) || next <= start) return;
      start = next;
    }
  }

  async *#walkList(dir) {
    const entries = await this.list(dir);
    for (const e of entries) {
      yield e;
      if (e.isdir) yield* this.#walkList(e.path);
    }
  }

  /** 批量查询文件信息并取下载直链；官方限制每次最多 100 个 fsid。 */
  async filemetas(fsIds) {
    const ids = fsIds.map(String);
    if (!ids.length) return [];
    // 接口要求数组元素是 uint64 数字；内部用字符串保存，这里拼回数字字面量
    const array = ids.every((id) => /^\d+$/.test(id)) ? `[${ids.join(',')}]` : JSON.stringify(ids);
    const data = await this.client.request('/xpan/multimedia', {
      params: { method: 'filemetas', fsids: array, dlink: 1 },
    });
    return (data.list ?? []).map(normalizeEntry);
  }

  /** 创建文件夹（用于首次使用时创建 /apps/{appname}）。 */
  async mkdir(pathname) {
    return this.client.request('/xpan/file', {
      params: { method: 'create' },
      form: { path: pathname, isdir: 1, size: 0, rtype: 0 },
    });
  }
}
