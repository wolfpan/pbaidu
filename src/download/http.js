import http from 'node:http';
import https from 'node:https';
import { UA, abortError } from '../util.js';

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

const agents = {
  http: new http.Agent({ keepAlive: true, maxSockets: 24, maxFreeSockets: 8 }),
  https: new https.Agent({ keepAlive: true, maxSockets: 24, maxFreeSockets: 8 }),
};

/** 连接池大小跟随配置的最大连接数；已建立的连接不受影响。 */
export function configureAgents(maxSockets) {
  agents.http = new http.Agent({ keepAlive: true, maxSockets: maxSockets + 8, maxFreeSockets: 8 });
  agents.https = new https.Agent({ keepAlive: true, maxSockets: maxSockets + 8, maxFreeSockets: 8 });
}

/**
 * GET 请求，手动跟随跳转（官方说明 dlink 可能返回 302，需保留鉴权参数）。
 * resolve 得到 { status, headers, res, url }，由调用方负责消费或销毁 res。
 */
export function httpGet(url, { headers = {}, signal, idleTimeoutMs = 60_000, maxRedirects = 5 } = {}) {
  return new Promise((resolve, reject) => {
    let hops = 0;
    const go = (current) => {
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      let target;
      try {
        target = new URL(current);
      } catch (err) {
        reject(err);
        return;
      }
      const secure = target.protocol === 'https:';
      const req = (secure ? https : http).request(
        target,
        {
          method: 'GET',
          agent: agents[secure ? 'https' : 'http'],
          // identity：禁止 gzip 等压缩，保证 Range 与 Content-Length 按原始字节对应
          headers: { 'User-Agent': UA, Accept: '*/*', 'Accept-Encoding': 'identity', ...headers },
          signal,
        },
        (res) => {
          const { statusCode, headers: h } = res;
          if (REDIRECTS.has(statusCode) && h.location && hops < maxRedirects) {
            hops += 1;
            res.resume();
            let next;
            try {
              next = new URL(h.location, target).href;
            } catch (err) {
              res.destroy();
              reject(err);
              return;
            }
            go(next);
            return;
          }
          resolve({ status: statusCode, headers: h, res, url: target.href });
        },
      );
      req.on('error', reject);
      req.setTimeout(idleTimeoutMs, () => {
        const err = new Error(`连接空闲超过 ${Math.round(idleTimeoutMs / 1000)} 秒`);
        err.code = 'ETIMEDOUT';
        req.destroy(err);
      });
      req.end();
    };
    go(url);
  });
}

/** 读取响应体（最多 limit 字节）并销毁连接，用于解析错误响应。 */
export async function readBody(res, limit = 16 * 1024) {
  const chunks = [];
  let length = 0;
  for await (const chunk of res) {
    chunks.push(chunk);
    length += chunk.length;
    if (length >= limit) {
      res.destroy();
      break;
    }
  }
  return Buffer.concat(chunks).toString('utf8');
}
