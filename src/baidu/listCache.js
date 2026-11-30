import fs from 'node:fs/promises';
import path from 'node:path';
import { readJson, writeJsonAtomic, createDebouncedSaver } from '../store/jsonStore.js';

const DEFAULT_TTL_MS = 10 * 60_000;

/**
 * 目录列表缓存（持久化）：官方频控额度不公开且可能很紧，
 * 同一目录在 TTL 内重复打开不再调用接口，进程重启后也仍然有效。
 */
export class ListingCache {
  constructor({ file, ttlMs = DEFAULT_TTL_MS, onError } = {}) {
    this.file = file;
    this.ttlMs = ttlMs;
    this.map = new Map();
    this.saver = createDebouncedSaver(() => this.#persist(), 2000, onError);
  }

  async load() {
    const data = await readJson(this.file, null).catch(() => null);
    for (const [key, item] of Object.entries(data?.entries ?? {})) {
      if (item?.expiresAt > Date.now() && Array.isArray(item.value)) this.map.set(key, item);
    }
  }

  get(key) {
    const item = this.map.get(key);
    if (!item) return null;
    if (item.expiresAt <= Date.now()) {
      this.map.delete(key);
      return null;
    }
    return item.value;
  }

  /** 这份列表是什么时候从网盘取回的；没有缓存时返回 null。 */
  savedAt(key) {
    const item = this.map.get(key);
    // 旧版本写入的缓存没有 savedAt，用过期时间反推
    return item ? (item.savedAt ?? item.expiresAt - this.ttlMs) : null;
  }

  set(key, value) {
    this.map.set(key, { value, expiresAt: Date.now() + this.ttlMs, savedAt: Date.now() });
    this.saver.schedule();
  }

  invalidate(prefix) {
    for (const key of this.map.keys()) {
      if (key.startsWith(prefix)) this.map.delete(key);
    }
    this.saver.schedule();
  }

  flush() {
    return this.saver.flush();
  }

  async #persist() {
    const entries = {};
    for (const [key, item] of this.map) {
      if (item.expiresAt > Date.now()) entries[key] = item;
    }
    await fs.mkdir(path.dirname(this.file), { recursive: true }).catch(() => {});
    await writeJsonAtomic(this.file, { entries });
  }
}
