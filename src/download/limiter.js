import { abortError } from '../util.js';

/** 全局限速（令牌桶，允许小额透支后等待补足）。rate 为 0 表示不限速。 */
export class SpeedLimiter {
  constructor() {
    this.rate = 0;
    this.tokens = 0;
    this.updated = performance.now();
    this.waiters = [];
    this.timer = null;
  }

  setRate(bytesPerSec) {
    this.rate = Math.max(0, Number(bytesPerSec) || 0);
    this.#refill();
    if (!this.rate) this.#drain((w) => w.resolve());
  }

  acquire(bytes, signal) {
    if (!this.rate || bytes <= 0) return Promise.resolve();
    if (signal?.aborted) return Promise.reject(abortError());
    this.#refill();
    this.tokens -= bytes;
    if (this.tokens >= 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, signal, onAbort: null };
      if (signal) {
        waiter.onAbort = () => {
          this.waiters = this.waiters.filter((w) => w !== waiter);
          reject(abortError());
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      this.waiters.push(waiter);
      if (!this.timer) this.timer = setInterval(() => this.#tick(), 50);
    });
  }

  stop() {
    this.#drain((w) => w.reject(abortError()));
  }

  #refill() {
    const now = performance.now();
    const burst = Math.max(this.rate, 1024 * 1024);
    this.tokens = Math.min(burst, this.tokens + ((now - this.updated) / 1000) * this.rate);
    this.updated = now;
  }

  #tick() {
    this.#refill();
    while (this.waiters.length && this.tokens >= 0) {
      const waiter = this.waiters.shift();
      this.#detach(waiter);
      waiter.resolve();
    }
    if (!this.waiters.length) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  #detach(waiter) {
    if (waiter.onAbort && waiter.signal) waiter.signal.removeEventListener('abort', waiter.onAbort);
  }

  #drain(settle) {
    for (const waiter of this.waiters.splice(0)) {
      this.#detach(waiter);
      settle(waiter);
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
