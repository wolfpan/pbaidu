const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const SENSITIVE_PARAM = /(access_token|refresh_token|client_secret|session_key|session_secret|device_code)=[^&\s"']+/gi;

/** 带脱敏的日志：token 等敏感串不会进入控制台、界面或落盘。 */
export class Logger {
  constructor({ maxLines = 600, stdout = true } = {}) {
    this.maxLines = maxLines;
    this.stdout = stdout;
    this.lines = [];
    this.listeners = new Set();
    this.secrets = new Set();
  }

  addSecret(value) {
    if (typeof value === 'string' && value.length >= 8) this.secrets.add(value);
  }

  redact(text) {
    let out = String(text).replace(SENSITIVE_PARAM, '$1=***');
    for (const secret of this.secrets) {
      if (secret && out.includes(secret)) out = out.split(secret).join('***');
    }
    return out;
  }

  log(level, args) {
    if ((LEVELS[level] ?? 20) < LEVELS.info) return;
    const msg = this.redact(args.map((a) => (typeof a === 'string' ? a : stringify(a))).join(' '));
    const line = { t: Date.now(), level, msg };
    this.lines.push(line);
    if (this.lines.length > this.maxLines) this.lines.splice(0, this.lines.length - this.maxLines);
    if (this.stdout) {
      const time = new Date(line.t).toLocaleTimeString('zh-CN', { hour12: false });
      (console[level] ?? console.log)(`[${time}] ${level.toUpperCase().padEnd(5)} ${msg}`);
    }
    for (const cb of this.listeners) {
      try {
        cb(line);
      } catch {
        /* 日志订阅者出错不影响主流程 */
      }
    }
    return line;
  }

  debug(...args) {
    return this.log('debug', args);
  }

  info(...args) {
    return this.log('info', args);
  }

  warn(...args) {
    return this.log('warn', args);
  }

  error(...args) {
    return this.log('error', args);
  }

  recent(count = 200) {
    return this.lines.slice(-count);
  }

  onLine(cb) {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
}

function stringify(value) {
  if (value instanceof Error) return value.message;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
