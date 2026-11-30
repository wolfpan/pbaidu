import fs from 'node:fs/promises';
import { readJson, writeJsonAtomic } from '../store/jsonStore.js';

/** access_token / refresh_token 只保存在服务端，永不下发给浏览器。 */
export class TokenStore {
  constructor(file, log) {
    this.file = file;
    this.log = log;
    this.data = null;
  }

  async load() {
    this.data = await readJson(this.file, null);
    if (this.data) this.#protect(this.data);
    return this.data;
  }

  get() {
    return this.data;
  }

  async save(data) {
    this.#protect(data);
    this.data = data;
    await writeJsonAtomic(this.file, data);
    if (process.platform !== 'win32') await fs.chmod(this.file, 0o600).catch(() => {});
  }

  async clear() {
    this.data = null;
    await fs.rm(this.file, { force: true });
  }

  #protect(data) {
    this.log?.addSecret(data.accessToken);
    this.log?.addSecret(data.refreshToken);
  }
}
