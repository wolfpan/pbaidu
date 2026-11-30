const SSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
};

function frame(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** Server-Sent Events 集线器：把任务进度、授权状态等实时推送给控制台页面。 */
export class SseHub {
  constructor() {
    this.clients = new Set();
    this.timer = setInterval(() => {
      for (const res of this.clients) res.write(': ping\n\n');
    }, 20_000);
    this.timer.unref();
  }

  handle(req, res) {
    res.writeHead(200, SSE_HEADERS);
    res.socket?.setNoDelay(true);
    res.write('retry: 2000\n\n');
    res.on('error', () => {});
    this.clients.add(res);
    req.on('close', () => {
      this.clients.delete(res);
    });
  }

  /** 只发给某一个订阅者（用于连接建立后的初始同步）。 */
  sendTo(res, event, data) {
    if (!res.writableEnded && !res.destroyed) res.write(frame(event, data));
  }

  send(event, data) {
    if (!this.clients.size) return;
    const payload = frame(event, data);
    for (const res of this.clients) {
      if (!res.writableEnded && !res.destroyed) res.write(payload);
    }
  }

  close() {
    clearInterval(this.timer);
    for (const res of this.clients) res.end();
    this.clients.clear();
  }
}
