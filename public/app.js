const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const state = {
  auth: null,
  api: null,
  settings: null,
  stats: null,
  tasks: new Map(),
  expansions: new Map(),
  selected: new Set(),
  dir: '',
  root: '',
  parent: null,
  files: [],
  sort: { key: 'name', dir: 1 },
  tab: 'files',
  pane: 'form',
  // 任务页的筛选 / 排序 / 多选
  taskView: { filter: 'all', query: '', sortKey: 'default', sortDir: 1 },
  taskSel: new Set(),
  taskAnchor: null,
  taskOrder: [],
  qrFor: null,
  reauthFlow: false,
  wasAuthorized: false,
  wasPending: false,
  logs: [],
  loopbackOnly: true,
  // 「本地」页：当前目录、条目、筛选、排序与多选
  local: { dir: '', parent: null, root: '', entries: [], filter: 'all', sortKey: 'name', sortDir: 1, focusPath: null, refreshTimer: 0, drawer: null, seq: 0, sel: new Set() },
  badAvatars: new Set(),
};

/* ---------- 小工具 ---------- */
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const icon = (name) => `<svg class="icon" aria-hidden="true"><use href="#${name}"/></svg>`;

function fmtBytes(n) {
  if (n == null || Number.isNaN(n)) return '';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let v = n;
  let i = -1;
  do {
    v /= 1024;
    i += 1;
  } while (v >= 1024 && i < units.length - 1);
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

const fmtSpeed = (bps) => (bps ? `${fmtBytes(bps)}/s` : '—');

function fmtEta(task) {
  const speed = task.progress?.speed || 0;
  const remain = task.size - (task.progress?.downloaded || 0);
  if (task.status !== 'downloading' || !speed || remain <= 0) return '—';
  const s = remain / speed;
  if (s < 60) return `${Math.ceil(s)} 秒`;
  if (s < 3600) return `${Math.ceil(s / 60)} 分`;
  return `${(s / 3600).toFixed(1)} 小时`;
}

const fmtTime = (ms) => (ms ? new Date(ms).toLocaleString('zh-CN', { hour12: false }) : '—');

async function api(pathname, { method = 'GET', body } = {}) {
  const res = await fetch(pathname, {
    method,
    headers: { 'X-PB': '1', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    /* 非 JSON 响应 */
  }
  if (!res.ok) {
    const err = new Error(data.error || `请求失败（HTTP ${res.status}）`);
    err.code = data.code;
    err.status = res.status;
    throw err;
  }
  return data;
}

function toast(message, type = 'info', ms = 4500) {
  // 弹窗在浏览器顶层，普通 toast 会被压在遮罩下面：有弹窗开着时，提示放进最后打开的那个弹窗里
  const dialogs = $$('dialog[open]');
  const host = (dialogs.length ? dialogs[dialogs.length - 1].querySelector('.toasts') : null) ?? $('#toasts');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  el.addEventListener('click', () => el.remove());
  host.append(el);
  setTimeout(() => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 260);
  }, ms);
}

const ICON_FOLDER =
  '<svg viewBox="0 0 24 24"><path d="M10 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8l-2-2z"/></svg>';
const ICON_FILE =
  '<svg viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6zm.5 7V3.5L19.5 9h-5z"/></svg>';

const VIP_LABEL = { 0: '普通用户', 1: '会员', 2: '超级会员' };

/* ---------- 标签页 ---------- */
function showTab(name) {
  state.tab = name;
  // 样式要按当前页面区分（比如设置页的提示居中），记在 body 上
  document.body.dataset.tab = name;
  $$('#tabs .tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${name}`));
  window.scrollTo(0, 0);
  syncSelectionClass();
  if (name === 'files') loadFiles(state.dir || state.settings?.appFolder);
  if (name === 'settings') {
    fillSettings();
    renderPanes();
  }
  if (name === 'tasks') requestAnimationFrame(redrawChunks);
  if (name === 'local') {
    // 远程访问时服务端不允许打开本机目录，按钮也就没有意义
    $('#btnLocalOpen').hidden = state.loopbackOnly === false;
    loadLocal(state.local.dir);
  }
}

/* 设置页内的「参数设置 / 运行日志」切换 */
function renderPanes() {
  $$('#settingsTabs .subtab').forEach((b) => b.classList.toggle('active', b.dataset.pane === state.pane));
  $$('#view-settings [data-panel]').forEach((el) => {
    el.hidden = el.dataset.panel !== state.pane;
  });
  if (state.pane === 'logs') renderLogs(true);
}

/* ---------- 授权（右上角账号 → 弹窗） ---------- */
function openAuth() {
  if (!state.auth) return; // 还没拿到服务端状态（比如停在密码登录页）
  const dlg = $('#authDialog');
  if (!dlg.open) {
    if (typeof dlg.showModal === 'function') dlg.showModal();
    else dlg.setAttribute('open', ''); // 旧浏览器没有顶层弹窗：退化为普通弹层
  }
  document.body.classList.add('dialog-open');
  renderAuth();
}

function closeAuth() {
  const dlg = $('#authDialog');
  if (typeof dlg.close === 'function') dlg.close();
  else dlg.removeAttribute('open');
  document.body.classList.remove('dialog-open');
}

const avatarUrl = (acc) => {
  const url = typeof acc?.avatarUrl === 'string' && acc.avatarUrl.startsWith('https://') ? acc.avatarUrl : '';
  return state.badAvatars.has(url) ? '' : url;
};

const avatarHtml = (acc) =>
  avatarUrl(acc) ? `<img class="avatar" src="${esc(avatarUrl(acc))}" alt="">` : `<span class="avatar placeholder">${icon('i-user')}</span>`;

function renderAuth() {
  const a = state.auth;
  if (!a) return;
  const device = a.device;
  // 已授权时只有用户主动点了「重新扫码授权」才显示扫码界面。否则用授权码模式完成授权后，
  // 设备码可能还在后台轮询，会误把账号页顶掉
  if (device?.status !== 'pending') state.reauthFlow = false;
  const pending = device?.status === 'pending' && (!a.authorized || state.reauthFlow);
  const noticeStatus = !a.authorized && !pending && device && ['expired', 'error', 'denied', 'cancelled'].includes(device.status)
    ? device.status
    : null;

  $('#authEmpty').hidden = a.authorized || pending || !!noticeStatus;
  $('#authPending').hidden = !pending;
  $('#authNotice').hidden = !noticeStatus;
  $('#authOk').hidden = !a.authorized || pending;
  $('#codeMode').hidden = a.authorized;
  $('#authAppFolder').textContent = state.settings?.appFolder ?? '';
  $('#accFolder').textContent = state.settings?.appFolder ?? '';
  // 没有应用凭证时没法发起授权，直接引导去设置
  const noCreds = !state.settings?.appKey || !state.settings?.secretKeySet;
  $('#authNoCreds').hidden = !noCreds;
  $('#btnStartAuth').hidden = noCreds;
  $('#btnGoSettings').hidden = !noCreds;

  if (pending) {
    $('#userCode').textContent = device.userCode;
    $('#verifyUrl').href = device.verificationUrl;
    // 用户码变了才重新加载二维码
    if (state.qrFor !== device.userCode) {
      state.qrFor = device.userCode;
      const img = $('#qrImg');
      delete img.dataset.fallback;
      img.hidden = false;
      $('#qrFallback').hidden = true;
      img.src = `/api/auth/device/qrcode?t=${Date.now()}`;
    }
    tickCountdown();
  }
  if (noticeStatus) {
    const map = {
      expired: ['二维码已过期', '设备码有效期 5 分钟。请重新获取后再扫码。', '重新获取二维码', true],
      denied: ['你取消了授权', '需要重新扫码才能使用。', '重新开始授权', false],
      cancelled: ['已取消', '需要时可以重新开始授权。', '重新开始授权', false],
      error: ['授权失败', device.error || '请重试；如果反复失败，请检查设置中的 AppKey / SecretKey。', '重试', true],
    };
    const [title, text, button, warn] = map[noticeStatus];
    $('#authNoticeTitle').textContent = title;
    $('#authNoticeText').textContent = text;
    $('#btnRestartAuth').textContent = button;
    $('#authNoticeIcon').classList.toggle('warn', warn);
  }
  if (a.authorized) {
    const acc = a.account ?? {};
    const url = avatarUrl(acc);
    const avatar = $('#accAvatar');
    if (url && avatar.getAttribute('src') !== url) avatar.src = url;
    avatar.hidden = !url;
    $('#accAvatarIcon').hidden = !!url;
    $('#accName').textContent = acc.netdiskName || '已授权账号';
    $('#accMeta').textContent = [acc.vipType != null ? VIP_LABEL[acc.vipType] ?? '' : '', acc.uk ? `UK ${acc.uk}` : '']
      .filter(Boolean)
      .join(' · ');
    const left = Math.ceil((a.expiresAt - Date.now()) / 86400_000);
    const tip = document.createElement('span');
    tip.className = 'tip';
    tip.dataset.tip = `约 ${left} 天后，届时自动刷新`;
    tip.innerHTML = '<svg class="icon" aria-hidden="true"><use href="#i-help"/></svg>';
    const dd = $('#accExpiry');
    dd.textContent = fmtTime(a.expiresAt);
    dd.appendChild(tip);
    const warning = $('#accWarning');
    warning.hidden = !a.reauthRequired;
    warning.textContent = a.reauthRequired ? a.lastError || '授权已失效，请重新扫码。' : '';
    $('#btnReauth').hidden = !a.reauthRequired;
  }
  renderAccountChip();

  if (a.authorized && !state.wasAuthorized) {
    state.wasAuthorized = true;
    state.wasPending = false;
    toast('百度网盘授权成功', 'success');
    closeAuth();
    showTab('files');
  } else if (!a.authorized) {
    state.wasAuthorized = false;
  }
  // 重新授权的扫码流程走完：直接关掉弹窗（首次授权已在上面处理）
  if (state.wasPending && !pending && device?.status === 'authorized') closeAuth();
  state.wasPending = pending;
}

function renderAccountChip() {
  const a = state.auth;
  const chip = $('#accountChip');
  const acc = a?.account ?? {};
  const pending = a?.device?.status === 'pending' && (!a?.authorized || state.reauthFlow);
  chip.hidden = false;
  chip.classList.toggle('is-anon', !a?.authorized);
  chip.classList.toggle('is-pending', pending);
  chip.classList.toggle('is-stale', !!a?.reauthRequired);
  if (!a?.authorized) {
    chip.innerHTML = `<span class="avatar-wrap">${avatarHtml(null)}<i class="avatar-dot"></i></span><span class="account-name">${pending ? '等待扫码…' : '授权'}</span>`;
    chip.title = pending ? '正在等待扫码确认，点击查看二维码' : '点击授权百度网盘';
    return;
  }
  const vip = acc.vipType === 2 ? '<span class="vip svip">SVIP</span>' : acc.vipType === 1 ? '<span class="vip">VIP</span>' : '';
  chip.innerHTML = `<span class="avatar-wrap">${avatarHtml(acc)}<i class="avatar-dot"></i></span><span class="account-name">${esc(acc.netdiskName || '已授权')}</span>${vip}<svg class="icon chev" aria-hidden="true"><use href="#i-chevron"/></svg>`;
  chip.title = '点击管理百度网盘授权';
}

function tickCountdown() {
  const device = state.auth?.device;
  if (!device || device.status !== 'pending') return;
  const left = Math.max(0, Math.ceil((device.expiresAt - Date.now()) / 1000));
  $('#authCountdown').textContent = left > 0 ? `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} 后过期` : '';
}

async function startDeviceAuth() {
  const buttons = $$('[data-auth="start"]');
  buttons.forEach((b) => {
    b.disabled = true;
  });
  try {
    state.auth = (await api('/api/auth/device/start', { method: 'POST' })).auth;
    renderAuth();
  } catch (err) {
    toast(`无法开始授权：${err.message}`, 'error', 8000);
  } finally {
    buttons.forEach((b) => {
      b.disabled = false;
    });
  }
}

/* ---------- 文件 ---------- */
const appFolder = () => state.settings?.appFolder ?? '';

/** 列表区域的空状态 / 加载中 / 错误提示。 */
function listState({ ic, title, text, actions = '', error = false, loading = false }) {
  return `<div class="list-state${error ? ' error' : ''}">
    ${loading ? '<span class="spinner" aria-hidden="true"></span>' : ic ? `<span class="ls-icon">${icon(ic)}</span>` : ''}
    ${title ? `<div class="ls-title">${esc(title)}</div>` : ''}
    ${text ? `<div class="ls-text">${esc(text)}</div>` : ''}
    ${actions ? `<div class="ls-actions">${actions}</div>` : ''}
  </div>`;
}

async function loadFiles(dir, { refresh = false } = {}) {
  const body = $('#fileBody');
  $('#filesAppFolder').textContent = appFolder();
  $('#filesFetchedAt').textContent = '';
  if (!state.auth?.authorized) {
    // 没有授权就不发请求，直接给出授权入口
    state.selected.clear();
    state.parent = null;
    $('#crumbs').innerHTML = '';
    $('#btnUp').disabled = true;
    body.innerHTML = listState({
      ic: 'i-user',
      title: '尚未连接百度网盘',
      text: '授权后即可浏览和下载应用目录里的文件。',
      actions: '<button class="btn primary" type="button" data-act="goauth">立即授权</button>',
    });
    renderSelection();
    return;
  }
  body.innerHTML = listState({ text: refresh ? '正在刷新…' : '正在加载…', loading: true });
  try {
    const data = await api(`/api/files?path=${encodeURIComponent(dir)}${refresh ? '&refresh=1' : ''}`);
    state.dir = data.path;
    state.root = data.root;
    state.parent = data.parent;
    state.files = data.list;
    state.selected.clear();
    // 列表有缓存：新放进网盘的文件不会立刻出现，这里明确告诉用户数据有多新
    $('#filesFetchedAt').textContent = data.fetchedAt
      ? `列表${data.cached ? '缓存于' : '获取于'} ${new Date(data.fetchedAt).toLocaleTimeString('zh-CN', { hour12: false })}${data.cached ? '，点「刷新」可从网盘重新读取' : ''}。`
      : '';
    renderCrumbs();
    renderFiles();
  } catch (err) {
    console.error(err);
    const folder = appFolder();
    const shown = folder.startsWith('/apps/') ? `我的应用数据/${folder.slice(6)}` : folder;
    const actions = err.code === 'DIR_NOT_FOUND'
      ? '<button class="btn" type="button" data-act="retry">刷新</button><button class="btn primary" type="button" data-act="mkdir">创建应用目录</button>'
      : err.status === 401
        ? '<button class="btn primary" type="button" data-act="goauth">立即授权</button>'
        : '<button class="btn" type="button" data-act="retry">重试</button>';
    const hint = err.code === 'DIR_NOT_FOUND'
      ? `如果你已经在百度网盘里往「${shown}」放过文件，目录其实已经存在，点「刷新」即可。`
      : '';
    body.innerHTML = listState({ ic: 'i-alert', title: err.message, text: hint, actions, error: true });
  }
}

function renderCrumbs() {
  const root = state.root || appFolder() || '/';
  const rootParts = root === '/' ? [] : root.slice(1).split('/').filter(Boolean);
  const parts = state.dir === '/' ? [] : state.dir.slice(1).split('/').filter(Boolean);
  // 面包屑从应用目录开始：更上层的路径没有访问权限，不应该出现可点击的入口
  const start = parts.length >= rootParts.length ? Math.max(0, rootParts.length - 1) : 0;
  let html = '';
  for (let i = start; i < parts.length; i += 1) {
    const acc = `/${parts.slice(0, i + 1).join('/')}`;
    const isRoot = i === rootParts.length - 1;
    const label = isRoot ? `应用目录（${esc(parts[i])}）` : esc(parts[i]);
    if (i > start) html += '<span class="sep">/</span>';
    html += i === parts.length - 1
      ? `<span class="cur">${label}</span>`
      : `<a href="#" data-dir="${esc(acc)}" title="${esc(acc)}">${label}</a>`;
  }
  $('#crumbs').innerHTML = html || '<span class="cur">/</span>';
  $('#btnUp').disabled = !state.parent || state.parent === state.dir;
  $('#btnUp').title = state.parent ? `返回 ${state.parent}` : '已经是应用目录的根';
}

function sortedEntries() {
  const { key, dir } = state.sort;
  const list = [...state.files];
  list.sort((a, b) => {
    if (a.isdir !== b.isdir) return a.isdir ? -1 : 1;
    let r = 0;
    if (key === 'size') r = a.size - b.size;
    else if (key === 'time') r = a.serverMtime - b.serverMtime;
    else r = String(a.name).localeCompare(String(b.name), 'zh-CN');
    return r * dir;
  });
  return list;
}

function renderFiles() {
  const list = sortedEntries();
  const body = $('#fileBody');
  if (!list.length) {
    body.innerHTML = listState({
      ic: 'i-folder',
      title: '这个目录是空的',
      text: '可以在百度网盘里把文件放进「我的应用数据」下的应用目录，然后点「刷新」。',
      actions: '<button class="btn" type="button" data-act="retry">刷新</button>',
    });
  } else {
    body.innerHTML = list
      .map((e) => {
        const selected = state.selected.has(e.fsId);
        const fileIcon = e.isdir
          ? `<span class="ico folder">${ICON_FOLDER}</span>`
          : `<span class="ico file cat-${e.category ?? 6}">${ICON_FILE}</span>`;
        return `<div class="fgrid frow${e.isdir ? ' isdir' : ' isfile'}${selected ? ' selected' : ''}" data-fsid="${esc(e.fsId)}">
          <div class="c-chk"><label class="checkbox"><input type="checkbox"${selected ? ' checked' : ''} aria-label="选择 ${esc(e.name)}"></label></div>
          <div class="c-name"><div class="name-cell">${fileIcon}<a class="fname" title="${esc(e.path)}">${esc(e.name)}</a></div></div>
          <div class="c-meta"><span class="size">${e.isdir ? '—' : fmtBytes(e.size)}</span><span class="time">${fmtTime(e.serverMtime * 1000)}</span></div>
          <div class="c-act"><button class="btn sm" type="button" data-act="download"><span class="long">${e.isdir ? '下载文件夹' : '下载'}</span><span class="short">下载</span></button></div>
        </div>`;
      })
      .join('');
  }
  $('#checkAll').checked = list.length > 0 && state.selected.size === list.length;
  renderSelection();
}

function renderSelection() {
  const n = state.selected.size;
  $('#selbar').hidden = n === 0;
  syncSelectionClass();
  $('#selCount').textContent = `已选 ${n} 项`;
}

/** 底部悬浮选择条会盖住列表末尾，要给列表末尾留出可滚动的空间：只看当前页面（选择状态切页后仍保留）。 */
function syncSelectionClass() {
  const n = state.tab === 'files' ? state.selected.size : state.tab === 'tasks' ? state.taskSel.size : state.tab === 'local' ? state.local.sel.size : 0;
  document.body.classList.toggle('has-selection', n > 0);
}

const entryOf = (fsId) => state.files.find((e) => e.fsId === fsId);

function setSelected(fsId, on) {
  if (on) state.selected.add(fsId);
  else state.selected.delete(fsId);
  const row = $(`.frow[data-fsid="${CSS.escape(fsId)}"]`, $('#fileBody'));
  if (row) {
    row.classList.toggle('selected', on);
    $('input[type="checkbox"]', row).checked = on;
  }
  renderSelection();
}

let pendingRedownload = null;

/** 询问已下载过的文件怎么办：返回 'skip' | 'all' | 'cancel'（Esc / 点遮罩 / 取消按钮都算 cancel）。 */
function askRedownload({ total, downloaded, folders, firstName }) {
  const dlg = $('#redownloadDialog');
  const single = total === 1 && !folders;
  const allDownloaded = downloaded === total && !folders;
  $('#redownloadText').textContent = single
    ? `「${firstName}」已下载过，是否重新下载？`
    : allDownloaded
      ? `选中的 ${total} 个文件都已下载过`
      : `${total} 个文件中 ${downloaded} 个已下载过`;
  $('#redownloadNote').hidden = !folders;
  const skipBtn = $('#btnRedownloadSkip');
  const allBtn = $('#btnRedownloadAll');
  skipBtn.hidden = allDownloaded;
  skipBtn.classList.toggle('primary', !allDownloaded);
  allBtn.classList.toggle('primary', allDownloaded);
  allBtn.textContent = single ? '重新下载' : '全部重新下载';
  pendingRedownload?.('cancel');
  return new Promise((resolve) => {
    pendingRedownload = resolve;
    openDialog(dlg);
  });
}

async function downloadEntries(entries) {
  if (!entries.length) return;
  try {
    const files = entries.filter((e) => !e.isdir);
    let opts = {};
    if (files.length) {
      // 文件夹也带上：预检不展开它，只用来统计数量（弹窗里的「文件夹内的文件同样处理」）
      const pre = await api('/api/tasks/precheck', { method: 'POST', body: { items: entries.map((e) => ({ ...e })) } });
      const downloaded = pre.results.filter((r) => r.downloaded);
      if (downloaded.length) {
        const first = files.find((f) => f.path === downloaded[0].path);
        const choice = await askRedownload({
          total: files.length,
          downloaded: downloaded.length,
          folders: pre.folders,
          firstName: first?.name ?? downloaded[0].path.split('/').pop(),
        });
        if (choice === 'cancel') return;
        opts = choice === 'skip' ? { skipDownloaded: true } : { force: true };
      }
    }
    const r = await api('/api/tasks', { method: 'POST', body: { items: entries.map((e) => ({ ...e })), ...opts } });
    const parts = [];
    if (r.added) parts.push(`已加入 ${r.added} 个文件`);
    if (r.folders) parts.push(`正在展开 ${r.folders} 个文件夹`);
    if (r.duplicates) parts.push(`${r.duplicates} 个已在队列中`);
    if (r.alreadyDownloaded) parts.push(`已跳过 ${r.alreadyDownloaded} 个已下载`);
    toast(parts.join('，') || '没有新增任务', 'success');
    // 什么都没加（全被跳过或已在队列里）：留在文件页，别把用户带到空荡荡的任务页
    if (r.added || r.folders) {
      state.selected.clear();
      renderFiles();
      showTab('tasks');
    }
  } catch (err) {
    toast(err.message, 'error', 8000);
  }
}

/* ---------- 任务 ---------- */
const STATUS_LABEL = { queued: '排队中', downloading: '下载中', paused: '已暂停', done: '已完成', failed: '失败', skipped: '已跳过' };
const ACTION_LABEL = { pause: '暂停', resume: '继续', retry: '重试', remove: '删除' };
const STATUS_ORDER = { downloading: 0, queued: 1, paused: 2, failed: 3, skipped: 4, done: 5 };
const UNFINISHED = new Set(['downloading', 'queued', 'paused', 'failed']);
// 各排序字段的默认方向：数值类从大到小，其余从小到大
const TASK_SORT_DIR = { default: 1, name: 1, size: -1, progress: -1, speed: -1, eta: 1, status: 1, created: 1 };
const BULK_DONE = { pause: '已暂停', resume: '已继续', retry: '已重新排队', remove: '已删除' };
const rowMap = new Map();
// 行内不放「删除」：删除只能先勾选任务，再在底部的浮动操作条里做
const ROW_ACTIONS = new Set(['pause', 'resume', 'retry']);
/** 失败后正在等待自动重试的任务：状态仍是排队中。「等待授权」不算，它卡在授权上而不是重试上。 */
const isRetrying = (t) => t.status === 'queued' && t.retries > 0 && !t.waitReason;
/** 重试次数已用完、被排到队尾的任务。 */
const isDeferred = (t) => isRetrying(t) && t.retries > (state.settings?.taskRetries ?? 0);
const fmtClock = (ms) => new Date(ms).toLocaleTimeString('zh-CN', { hour12: false });

/** 等待自动重试的任务的备注：失败原因，以及第几次重试 / 是否已排到队尾。 */
function retryNote(task) {
  const pending = task.retryAt > Date.now();
  let info;
  if (isDeferred(task)) {
    info = `已失败 ${task.retries} 次，排到队尾${pending ? `，${fmtClock(task.retryAt)} 后再试` : '，等其它任务完成后再试'}`;
  } else {
    info = `第 ${task.retries}/${state.settings?.taskRetries ?? 0} 次自动重试${pending ? `，${fmtClock(task.retryAt)} 再试` : ''}`;
  }
  return task.error ? `${task.error}；${info}` : info;
}

function actionsFor(task) {
  switch (task.status) {
    case 'downloading':
      return ['pause', 'remove'];
    case 'queued':
      // 等待自动重试的可以立即再试，不必等退避时间
      return isRetrying(task) ? ['retry', 'pause', 'remove'] : ['pause', 'remove'];
    case 'paused':
      return ['resume', 'remove'];
    case 'failed':
      return ['retry', 'remove'];
    default:
      return ['remove'];
  }
}

const progressOf = (t) => (t.status === 'done' ? 100 : t.size ? ((t.progress?.downloaded || 0) / t.size) * 100 : 0);
/** 剩余秒数；算不出来的排在最后。 */
const etaOf = (t) =>
  t.status === 'downloading' && t.progress?.speed > 0 ? (t.size - (t.progress?.downloaded || 0)) / t.progress.speed : Number.POSITIVE_INFINITY;

/** 当前筛选条件下要显示的任务，按所选方式排序。 */
function visibleTasks() {
  const { filter, query, sortKey, sortDir } = state.taskView;
  const q = query.trim().toLowerCase();
  const list = [...state.tasks.values()].filter((t) => {
    if (filter === 'unfinished') {
      if (!UNFINISHED.has(t.status)) return false;
    } else if (filter === 'failed') {
      // 失败不再终结任务：失败后等待自动重试的也列在这里
      if (t.status !== 'failed' && !isRetrying(t)) return false;
    } else if (filter !== 'all' && t.status !== filter) return false;
    return !q || t.path.toLowerCase().includes(q);
  });
  const byStatus = (a, b) => (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9);
  const byCreated = (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id);
  // 与服务端的调度顺序一致：排到队尾的排在其它任务之后
  const byQueue = (a, b) => Number(isDeferred(a)) - Number(isDeferred(b)) || byCreated(a, b);
  const compare = {
    default: (a, b) => byStatus(a, b) || byQueue(a, b),
    status: (a, b) => byStatus(a, b) || byQueue(a, b),
    name: (a, b) => a.name.localeCompare(b.name, 'zh-CN') || byCreated(a, b),
    size: (a, b) => a.size - b.size || byCreated(a, b),
    progress: (a, b) => progressOf(a) - progressOf(b) || byCreated(a, b),
    speed: (a, b) => (a.progress?.speed || 0) - (b.progress?.speed || 0) || byCreated(a, b),
    eta: (a, b) => etaOf(a) - etaOf(b) || byCreated(a, b),
    created: byCreated,
  }[sortKey];
  return list.sort((a, b) => compare(a, b) * sortDir);
}

function buildRow() {
  const tr = document.createElement('div');
  tr.innerHTML = `
    <div class="c-chk"><label class="checkbox"><input type="checkbox" aria-label="选择该任务"></label></div>
    <div class="c-name"><div class="tname"></div><div class="tsub"></div></div>
    <div class="c-meta"><span class="size"></span><span class="speed"></span><span class="eta"></span></div>
    <div class="c-prog"><div class="bar"><i></i></div><canvas class="chunks"></canvas><div class="ptext"></div></div>
    <div class="c-status"><span class="status"></span></div>
    <div class="c-err err"></div>
    <div class="c-actions actions"></div>`;
  return tr;
}

function updateRow(tr, task) {
  const p = task.progress ?? {};
  const retrying = isRetrying(task);
  const sig = JSON.stringify([
    task.name, task.relDir, task.size, task.status, task.error, task.waitReason, task.reason, task.md5Check, task.finalPath,
    p.downloaded, p.speed, p.chunksDone, p.chunkCount, p.inflight?.length, p.bitmapHex,
    // 重试备注依赖重试次数、重试时间和设置里的次数上限，文本变了才需要重画
    retrying ? retryNote(task) : '',
  ]);
  if (tr._sig === sig) return;
  tr._sig = sig;
  tr.className = `tgrid trow status-${task.status}`;
  tr.dataset.id = task.id;
  $('.tname', tr).textContent = task.name;
  $('.tname', tr).title = task.finalPath || task.path;
  $('.tsub', tr).textContent = task.relDir ? `${task.relDir}/` : '';
  $('.size', tr).textContent = fmtBytes(task.size);
  const pct = task.size ? Math.min(100, (p.downloaded / task.size) * 100) : 100;
  $('.bar > i', tr).style.width = `${task.status === 'done' ? 100 : pct}%`;
  $('.ptext', tr).textContent = task.status === 'done'
    ? (task.md5Check === 'mismatch' ? '100%（MD5 与云端记录不一致）' : '100%')
    : task.status === 'skipped' ? '已跳过'
      : `${pct.toFixed(1)}%${p.chunkCount > 1 ? ` · ${p.chunksDone}/${p.chunkCount} 块` : ''}`;
  // 不在下载时速度/剩余留空：手机上这两个值会和大小排在同一行，留空即自动隐藏
  const running = task.status === 'downloading';
  $('.speed', tr).textContent = running ? fmtSpeed(p.speed) : '';
  $('.eta', tr).textContent = running ? fmtEta(task) : '';
  const status = $('.status', tr);
  status.textContent = retrying ? '待重试' : (STATUS_LABEL[task.status] ?? task.status);
  status.className = `status ${task.status}${retrying ? ' retrying' : ''}`;
  const err = $('.err', tr);
  err.textContent = retrying ? retryNote(task) : (task.error || task.waitReason || task.reason || '');
  err.classList.toggle('wait', retrying || (!task.error && (!!task.waitReason || task.status === 'skipped')));
  $('.actions', tr).innerHTML = actionsFor(task)
    .filter((a) => ROW_ACTIONS.has(a))
    .map((a) => `<button class="btn sm" type="button" data-act="${a}">${ACTION_LABEL[a]}</button>`)
    .join('');
  drawChunks($('.chunks', tr), p);
}

function drawChunks(canvas, p) {
  const count = p.chunkCount || 0;
  if (count < 2 || count > 2048) {
    canvas.hidden = true;
    return;
  }
  canvas.hidden = false;
  const ratio = window.devicePixelRatio || 1;
  const width = Math.round((canvas.clientWidth || 220) * ratio);
  if (canvas.width !== width) {
    canvas.width = width;
    canvas.height = Math.round(5 * ratio);
  }
  const ctx = canvas.getContext('2d');
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  const hex = p.bitmapHex || '';
  const inflight = new Set(p.inflight || []);
  const slot = canvas.width / count;
  for (let i = 0; i < count; i += 1) {
    const done = hex.slice(i * 2, i * 2 + 2) === '01';
    ctx.fillStyle = done ? '#2563eb' : inflight.has(i) ? '#f59e0b' : '#e5e7eb';
    ctx.fillRect(Math.round(i * slot), 0, Math.max(1, Math.round(slot)), canvas.height);
  }
}

/** 行是在隐藏状态下画出来的（宽度为 0），切到任务页时按真实宽度重画分块图。 */
function redrawChunks() {
  rowMap.forEach((tr, id) => {
    const canvas = $('.chunks', tr);
    if (canvas && !canvas.hidden) drawChunks(canvas, state.tasks.get(id)?.progress);
  });
}

function renderTasks() {
  const tbody = $('#taskBody');
  const order = visibleTasks();
  state.taskOrder = order.map((t) => t.id);
  // 选择只包含当前列表里看得见的任务：被删除、被清理，或因为状态变化/筛选而不在列表里的，自动移出选择，
  // 这样操作条上的数量永远和屏幕上勾选的行一致
  const visible = new Set(state.taskOrder);
  for (const id of state.taskSel) if (!visible.has(id)) state.taskSel.delete(id);
  const seen = new Set();
  let cursor = tbody.firstElementChild;
  for (const task of order) {
    seen.add(task.id);
    let tr = rowMap.get(task.id);
    if (!tr) {
      tr = buildRow();
      rowMap.set(task.id, tr);
    }
    if (tr === cursor) {
      cursor = cursor.nextElementSibling;
    } else {
      tbody.insertBefore(tr, cursor);
    }
    updateRow(tr, task);
    applyRowSelection(tr);
  }
  for (const [id, tr] of rowMap) {
    if (!seen.has(id)) {
      tr.remove();
      rowMap.delete(id);
    }
  }
  // 空状态要分清"还没有任务"和"筛选后没有匹配"
  const filtering = state.taskView.filter !== 'all' || state.taskView.query.trim() !== '';
  $('#taskEmpty').hidden = order.length > 0;
  $('#taskEmptyText').textContent = filtering ? '没有符合条件的任务。' : '还没有任务。到「文件」页选择文件或文件夹，点击「下载」。';
  $('#btnClearTaskFilter').hidden = !filtering;
  $('#taskEmptyIcon').setAttribute('href', filtering ? '#i-search' : '#i-download');
  renderTaskSelection();
  renderStats();
}

/* ----- 任务的筛选 / 排序 / 多选 ----- */
function renderTaskTools() {
  const { sortKey, sortDir } = state.taskView;
  $('#taskSort').value = sortKey;
  $('#taskSortDir').textContent = sortDir === 1 ? '↑' : '↓';
  $$('#taskWrap .th[data-sort]').forEach((th) => {
    const on = th.dataset.sort === sortKey;
    th.classList.toggle('sorted', on);
    th.classList.toggle('desc', on && sortDir === -1);
  });
}

function setTaskSort(key) {
  const v = state.taskView;
  // 换字段时回到该字段的默认方向；再点同一列则翻转
  v.sortDir = v.sortKey === key ? -v.sortDir : TASK_SORT_DIR[key];
  v.sortKey = key;
  renderTaskTools();
  renderTasks();
}

function applyRowSelection(tr) {
  const on = state.taskSel.has(tr.dataset.id);
  tr.classList.toggle('selected', on);
  const box = $('input[type="checkbox"]', tr);
  if (box) box.checked = on;
}

function setTaskSelected(id, on) {
  if (on) state.taskSel.add(id);
  else state.taskSel.delete(id);
  const tr = rowMap.get(id);
  if (tr) applyRowSelection(tr);
  renderTaskSelection();
}

function clearTaskSelection() {
  state.taskSel.clear();
  rowMap.forEach(applyRowSelection);
  renderTaskSelection();
}

function renderTaskSelection() {
  const sel = state.taskSel;
  const visible = state.taskOrder;
  const picked = visible.filter((id) => sel.has(id)).length;
  const all = $('#taskCheckAll');
  all.checked = visible.length > 0 && picked === visible.length;
  all.indeterminate = picked > 0 && picked < visible.length;
  all.disabled = visible.length === 0;
  $('#taskSelbar').hidden = sel.size === 0;
  $('#taskSelCount').textContent = `已选 ${sel.size} 项`;
  // 批量按钮只对选中任务里适用的状态生效，全都不适用时置灰
  const chosen = [...sel].map((id) => state.tasks.get(id)).filter(Boolean);
  $$('#taskSelbar [data-bulk]').forEach((btn) => {
    if (btn.dataset.bulk !== 'clear') btn.disabled = !chosen.some((t) => actionsFor(t).includes(btn.dataset.bulk));
  });
  syncSelectionClass();
}

/** 删除前确认：没下完的任务会丢掉已下载的部分，已完成的只是从列表里移除。 */
function confirmRemove(tasks) {
  const list = tasks.filter(Boolean);
  if (!list.length) return false;
  const partial = list.filter((t) => UNFINISHED.has(t.status) && (t.progress?.downloaded || 0) > 0).length;
  if (list.length === 1) return partial === 0 || window.confirm('任务还没下完，删除会丢弃已下载的部分。确定吗？');
  const note = partial > 0 ? `\n其中 ${partial} 个还没下完，已下载的部分会被丢弃。` : '\n已下载的文件不会被删除。';
  return window.confirm(`确定从列表中删除选中的 ${list.length} 个任务吗？${note}`);
}

/** 对选中的任务批量执行操作：服务端没有批量接口，逐个调用现有的单任务接口。 */
async function bulkTaskAction(action) {
  const targets = [...state.taskSel].map((id) => state.tasks.get(id)).filter(Boolean);
  if (!targets.length) return;
  if (action === 'remove' && !confirmRemove(targets)) return;
  // 服务端对不适用的状态会直接忽略，这里先筛掉，提示的数字才对得上
  const ids = targets.filter((t) => actionsFor(t).includes(action)).map((t) => t.id);
  if (!ids.length) return;
  const results = await Promise.allSettled(
    ids.map((id) => api(`/api/tasks/${encodeURIComponent(id)}/action`, { method: 'POST', body: { action } })),
  );
  const failed = results.filter((r) => r.status === 'rejected');
  if (failed.length) toast(`${BULK_DONE[action]} ${ids.length - failed.length} 个任务，${failed.length} 个失败：${failed[0].reason.message}`, 'error', 8000);
  else toast(`${BULK_DONE[action]} ${ids.length} 个任务`, 'success');
}

function renderStats() {
  const s = state.stats ?? {};
  $('#stSpeed').textContent = fmtSpeed(s.speed || 0);
  $('#stActive').textContent = s.active ?? 0;
  $('#stQueued').textContent = s.queued ?? 0;
  $('#stPaused').textContent = s.paused ?? 0;
  $('#stDone').textContent = s.done ?? 0;
  const failed = $('#stFailed');
  // 失败不再终结任务：失败后等待自动重试的也算进来，一眼能看出有几个任务出了问题
  const failedCount = (s.failed ?? 0) + (s.retrying ?? 0);
  failed.textContent = failedCount;
  failed.classList.toggle('bad', failedCount > 0);
  // 远程访问时服务端不允许打开本机目录，按钮也就没有意义
  const remote = state.loopbackOnly === false;
  $('#btnOpenDir').hidden = remote;
  $('.summary-actions').classList.toggle('odd', remote);
  const badge = $('#taskBadge');
  const pending = (s.active ?? 0) + (s.queued ?? 0);
  badge.hidden = pending === 0;
  badge.textContent = pending > 99 ? '99+' : String(pending);
  $('#btnPauseAll').disabled = pending === 0 && !s.paused;
  $('#btnResumeAll').disabled = !(s.paused > 0) && !s.pausedAll;
}

function renderAlerts() {
  const el = $('#queueAlert');
  const s = state.stats ?? {};
  const a = state.api ?? {};
  const rows = [];
  if (state.auth?.reauthRequired) {
    rows.push([state.auth.lastError || '授权已失效，请重新扫码。', '<button class="btn sm" type="button" data-act="goauth">重新授权</button>']);
  }
  if (s.holding && s.holdReason) rows.push([`暂不领取新任务：${s.holdReason}`]);
  if (a.cooldownUntil && a.cooldownUntil > Date.now()) {
    rows.push([`网盘接口冷却中，${fmtTime(a.cooldownUntil)} 后自动恢复。已拿到下载地址的任务不受影响。`]);
  }
  el.hidden = rows.length === 0;
  el.innerHTML = rows
    .map(([text, action]) => `<div class="alert-row">${icon('i-alert')}<span>${esc(text)}</span>${action ?? ''}</div>`)
    .join('');
}

async function taskAction(id, action) {
  try {
    if (id) await api(`/api/tasks/${encodeURIComponent(id)}/action`, { method: 'POST', body: { action } });
    else await api('/api/tasks/action', { method: 'POST', body: { action } });
  } catch (err) {
    toast(err.message, 'error');
  }
}

/* ---------- 本地文件（已经下载到本机的） ---------- */
/* 弹窗开关：抽屉上面还会叠「移动」「预览」弹窗，所以关闭时要看是否还有别的弹窗开着 */
function openDialog(dlg) {
  if (!dlg.open) {
    if (typeof dlg.showModal === 'function') dlg.showModal();
    else dlg.setAttribute('open', ''); // 旧浏览器没有顶层弹窗：退化为普通弹层
  }
  document.body.classList.add('dialog-open');
}

function closeDialog(dlg) {
  if (dlg.open) {
    if (typeof dlg.close === 'function') dlg.close();
    else dlg.removeAttribute('open');
  }
  syncDialogOpen();
}

function syncDialogOpen() {
  document.body.classList.toggle('dialog-open', $('dialog[open]') !== null);
}

const LOCAL_SORT_DIR = { name: 1, type: 1, size: -1, date: -1 };
const KIND_LABEL = { folder: '文件夹', video: '视频', audio: '音频', image: '图片', doc: '文档', text: '文本', archive: '压缩包', app: '程序', other: '文件' };
// 类别编号与网盘列表的 category 一致，沿用文件页的图标配色：1 视频 2 音频 3 图片 4 文档 5 应用 6 其它
const KIND_CATEGORY = { video: 1, audio: 2, image: 3, doc: 4, app: 5 };
const TYPE_LABEL = {
  pdf: 'PDF 文档', doc: 'Word 文档', docx: 'Word 文档', xls: 'Excel 表格', xlsx: 'Excel 表格', csv: 'CSV 表格',
  ppt: 'PowerPoint 演示', pptx: 'PowerPoint 演示', epub: 'EPUB 电子书', txt: '纯文本',
  srt: 'SRT 字幕', ass: 'ASS 字幕', vtt: 'VTT 字幕', lrc: 'LRC 歌词', md: 'Markdown',
};
const EXT_KIND = {};
// 浏览器能直接播放 / 显示的格式，与服务端允许内联返回的类型一致
const STREAMABLE = new Set();
for (const [kind, exts] of Object.entries({
  video: 'mp4 m4v webm mov mkv avi wmv flv mpg mpeg ogv 3gp ts m2ts mts rmvb rm',
  audio: 'mp3 m4a aac wav ogg oga opus flac wma ape aiff aif mka',
  image: 'jpg jpeg png gif webp bmp avif ico',
  doc: 'pdf doc docx xls xlsx ppt pptx epub mobi azw3 djvu chm',
  text: 'txt md markdown srt ass ssa vtt lrc json csv log xml html htm js ts css yml yaml ini conf cfg nfo m3u m3u8',
  archive: 'zip rar 7z tar gz tgz bz2 xz zst iso',
  app: 'exe msi apk dmg pkg sh bat cmd ps1 jar',
})) {
  for (const ext of exts.split(' ')) EXT_KIND[ext] = kind;
}
for (const ext of 'mp4 m4v webm mov mkv avi wmv flv mpg mpeg ogv 3gp ts m2ts mts mp3 m4a aac wav ogg oga opus flac wma ape aiff aif jpg jpeg png gif webp bmp avif ico'.split(' ')) {
  STREAMABLE.add(ext);
}
const TEXT_PREVIEW_BYTES = 256 * 1024;
const DISK_LOW_BYTES = 5 * 1024 ** 3;
const local = state.local;
const mover = { entry: null, mode: 'move', dir: '', seq: 0 };
const preview = { list: [], index: 0, seq: 0 };

const kindOf = (e) => (e.isDir ? 'folder' : EXT_KIND[e.ext] ?? 'other');
const typeLabel = (e) => (e.isDir ? '文件夹' : !e.ext ? '文件' : TYPE_LABEL[e.ext] ?? `${e.ext.toUpperCase()} ${KIND_LABEL[kindOf(e)]}`);
/** 能在弹窗里播放 / 预览的：视频、音频、图片、PDF，以及文本。 */
const canPreview = (e) => !e.isDir && !e.partial && (kindOf(e) === 'text' || STREAMABLE.has(e.ext) || e.ext === 'pdf');
const parentOf = (rel) => (rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '');
const mediaUrl = (e) => `/media?path=${encodeURIComponent(e.path)}`;
/** 磁盘上的完整路径：下载目录 + 相对路径，分隔符跟随服务端的写法。 */
function localAbs(rel) {
  if (!rel) return local.root;
  const sep = local.root.includes('\\') ? '\\' : '/';
  return local.root + sep + rel.split('/').join(sep);
}

function localIcon(e) {
  if (e.isDir) return `<span class="ico folder">${ICON_FOLDER}</span>`;
  return `<span class="ico file cat-${KIND_CATEGORY[kindOf(e)] ?? 6}">${ICON_FILE}</span>`;
}

/** 当前筛选、排序下要显示的条目；文件夹始终排在前面（与文件页一致）。 */
function sortedLocal() {
  const order = { folder: 0, video: 1, audio: 2, image: 3, doc: 4, text: 5, archive: 6, app: 7, other: 8 };
  const byName = (a, b) => a.name.localeCompare(b.name, 'zh-CN');
  const compare = {
    name: byName,
    type: (a, b) => order[kindOf(a)] - order[kindOf(b)] || a.ext.localeCompare(b.ext) || byName(a, b),
    size: (a, b) => a.size - b.size || byName(a, b),
    date: (a, b) => a.createdAt - b.createdAt || byName(a, b),
  }[local.sortKey];
  const dir = local.sortDir;
  return local.entries
    .filter((e) => local.filter === 'all' || (!e.isDir && kindOf(e) === local.filter))
    .sort((a, b) => (a.isDir === b.isDir ? 0 : a.isDir ? -1 : 1) || compare(a, b) * dir);
}

/** 面包屑：第一级是下载目录本身，后面是各级文件夹；最后一段不可点。 */
function localCrumbs(dir) {
  const parts = dir ? dir.split('/') : [];
  let html = parts.length ? '<a href="#" data-dir="" title="下载目录">下载目录</a>' : '<span class="cur">下载目录</span>';
  parts.forEach((part, i) => {
    const acc = parts.slice(0, i + 1).join('/');
    html += `<span class="sep">/</span>${
      i === parts.length - 1 ? `<span class="cur">${esc(part)}</span>` : `<a href="#" data-dir="${esc(acc)}" title="${esc(acc)}">${esc(part)}</a>`
    }`;
  });
  return html;
}

function localRow(e) {
  const tags = `${e.locked ? '<span class="tag busy">下载中</span>' : ''}${e.partial && !e.locked ? '<span class="tag">未完成</span>' : ''}`;
  const label = esc(typeLabel(e));
  // 半成品没法下载到设备，不给勾选
  const selected = local.sel.has(e.path);
  const chk = e.partial
    ? '<div class="c-chk"><label class="checkbox off" title="还没下完"><input type="checkbox" disabled></label></div>'
    : `<div class="c-chk"><label class="checkbox"><input type="checkbox"${selected ? ' checked' : ''} aria-label="选择 ${esc(e.name)}"></label></div>`;
  return `<div class="lgrid lrow ${e.isDir ? 'isdir' : 'isfile'}${e.partial ? ' partial' : ''}${selected ? ' selected' : ''}" data-path="${esc(e.path)}" title="${esc(localAbs(e.path))}">
    ${chk}
    <div class="c-name"><div class="name-cell">${localIcon(e)}<span class="fname">${esc(e.name)}</span>${tags}</div></div>
    <div class="c-type">${label}</div>
    <div class="c-meta"><span class="size">${e.isDir ? '—' : fmtBytes(e.size)}</span><span class="mtype">${label}</span><span class="time">${fmtTime(e.createdAt)}</span></div>
    <div class="c-act"><button class="btn icon sm row-more" type="button" data-act="drawer" aria-label="更多操作" title="更多操作">${icon('i-more')}</button></div>
  </div>`;
}

async function loadLocal(dir, { quiet = false } = {}) {
  const body = $('#localBody');
  const seq = ++local.seq;
  // 换了目录，原来勾选的已经不在眼前；原地刷新则保留
  if (dir !== local.dir && local.sel.size) {
    local.sel.clear();
    renderLocalSelection();
  }
  if (!quiet) body.innerHTML = listState({ text: '正在读取…', loading: true });
  try {
    const data = await api(`/api/local/list?path=${encodeURIComponent(dir)}`);
    if (seq !== local.seq) return; // 期间用户又点了别的目录，以最后一次为准
    Object.assign(local, { dir: data.path, parent: data.parent, root: data.root, disk: data.disk, entries: data.list });
    // 勾选的条目被移走或删掉了，就移出选择
    const alive = new Set(local.entries.filter((e) => !e.partial).map((e) => e.path));
    for (const p of local.sel) if (!alive.has(p)) local.sel.delete(p);
    renderLocal();
  } catch (err) {
    // 后台刷新失败不打扰：下次切到本页、或做完操作之后还会再读
    if (quiet || seq !== local.seq) return;
    console.error(err);
    body.innerHTML = listState({
      ic: 'i-alert',
      title: err.message,
      actions: '<button class="btn" type="button" data-act="local-refresh">重试</button>',
      error: true,
    });
  }
}

function renderLocal() {
  const list = sortedLocal();
  $('#localCrumbs').innerHTML = localCrumbs(local.dir);
  $('#btnLocalUp').disabled = local.parent === null;
  $('#btnLocalUp').title = local.parent === null ? '已经在下载目录的根' : `返回 ${local.parent.split('/').pop() || '下载目录'}`;
  $('#localRoot').textContent = local.root;
  $('#localRoot').title = local.root;
  const files = local.entries.filter((e) => !e.isDir);
  const partial = files.filter((e) => e.partial).length;
  $('#localSummary').textContent = `　${local.entries.length} 项，${files.length} 个文件共 ${fmtBytes(files.reduce((sum, e) => sum + e.size, 0))}`
    + (partial ? `，其中 ${partial} 个还没下完` : '');
  const disk = $('#localDisk');
  disk.hidden = !local.disk;
  if (local.disk) {
    // 剩得太少时下载很快会因空间不足失败，标红提醒
    disk.classList.toggle('bad', local.disk.free < DISK_LOW_BYTES);
    disk.textContent = `　磁盘剩余 ${fmtBytes(local.disk.free)}，共 ${fmtBytes(local.disk.total)}`;
  }
  const body = $('#localBody');
  if (!local.entries.length) {
    body.innerHTML = listState({
      ic: 'i-folder',
      title: local.dir ? '这个文件夹是空的' : '下载目录里还没有文件',
      actions: '<button class="btn" type="button" data-act="local-refresh">刷新</button>',
    });
  } else if (!list.length) {
    body.innerHTML = listState({
      ic: 'i-search',
      title: '没有这个类型的文件',
      actions: '<button class="btn" type="button" data-act="local-clear-filter">显示全部类型</button>',
    });
  } else {
    body.innerHTML = list.map(localRow).join('');
  }
  if (local.focusPath) {
    // 操作之后把焦点还给同一行的按钮：行是重新渲染的，不还的话键盘焦点会丢
    const row = $$('#localBody .lrow').find((el) => el.dataset.path === local.focusPath);
    local.focusPath = null;
    $('.row-more', row)?.focus({ preventScroll: true });
  }
  renderLocalSelection();
}

function renderLocalSort() {
  $('#localSortKey').value = local.sortKey;
  $('#localSortDir').textContent = local.sortDir === 1 ? '↑' : '↓';
}

/* ----- 多选 → 下载到本地 ----- */
function renderLocalSelection() {
  const shown = sortedLocal().filter((e) => !e.partial);
  $('#localCheckAll').checked = shown.length > 0 && shown.every((e) => local.sel.has(e.path));
  $('#localSelbar').hidden = local.sel.size === 0;
  $('#localSelCount').textContent = `已选 ${local.sel.size} 项`;
  syncSelectionClass();
}

function setLocalSelected(path, on) {
  if (on) local.sel.add(path);
  else local.sel.delete(path);
  const row = $$('#localBody .lrow').find((el) => el.dataset.path === path);
  if (row) {
    row.classList.toggle('selected', on);
    $('input[type="checkbox"]', row).checked = on;
  }
  renderLocalSelection();
}

/**
 * 保存到当前设备，也就是打开控制台的这台手机或电脑。
 * 只有一个文件时直接给原文件，浏览器能断点续传；多个或带文件夹时，由服务端边读边打成一个 zip。
 */
async function saveToDevice(entries) {
  const frame = downloadFrame();
  if (entries.length === 1 && !entries[0].isDir) {
    frame.src = `${mediaUrl(entries[0])}&download=1`;
    return;
  }
  // 选中的路径可能有成千上万个，放不进地址栏：先交给服务端登记，换回一个带令牌的地址
  const { token } = await api('/api/local/download', { method: 'POST', body: { paths: entries.map((e) => e.path) } });
  frame.src = `/download?token=${encodeURIComponent(token)}`;
}

/** 发起下载用的隐藏框架。正常下载时浏览器不会触发它的 load；触发了说明服务端返回的是错误信息。 */
function downloadFrame() {
  let frame = $('#downloadFrame');
  if (!frame) {
    frame = document.createElement('iframe');
    frame.id = 'downloadFrame';
    frame.hidden = true;
    document.body.append(frame);
  }
  frame.onload = () => {
    const text = frame.contentDocument?.body?.textContent?.trim() ?? '';
    try {
      const data = JSON.parse(text);
      if (data.code === 'LOGIN') $('#loginMask').hidden = false;
      else if (data.error) {
        toast(data.error, 'error', 8000);
        // 多半是文件已经被删掉或改名了，列表跟着刷新
        scheduleLocalRefresh();
      }
    } catch {
      /* 不是接口错误 */
    }
  };
  return frame;
}

/** 任务状态一变（开始下载、完成、暂停、移除），下载目录里的文件名和占用情况就会跟着变。 */
function scheduleLocalRefresh() {
  clearTimeout(local.refreshTimer);
  local.refreshTimer = setTimeout(() => {
    if (state.tab === 'local') loadLocal(local.dir, { quiet: true });
  }, 800);
}

/* ----- 抽屉：文件详情 + 操作菜单 ----- */
function openDrawer(entry) {
  local.drawer = entry;
  renderDrawer();
  openDialog($('#localDrawer'));
  $('#btnCloseDrawer').focus();
}

function closeDrawer() {
  local.drawer = null;
  closeDialog($('#localDrawer'));
}

function renderDrawer() {
  const e = local.drawer;
  if (!e) return;
  const { locked, partial, isDir } = e;
  $('#drawerIcon').innerHTML = localIcon(e);
  $('#drawerName').textContent = e.name;
  const tag = $('#drawerTag');
  tag.hidden = !(locked || partial);
  tag.textContent = locked ? '下载中' : '未完成';
  tag.classList.toggle('busy', locked);
  const notice = $('#drawerNotice');
  notice.hidden = !(locked || partial);
  notice.textContent = locked
    ? (isDir ? '文件夹里有任务正在下载，请先到「任务」页暂停' : '文件正在下载，请先到「任务」页暂停')
    : '还没下完，只能删除';
  const facts = [
    ['类型', typeLabel(e)],
    ['大小', isDir ? '—' : fmtBytes(e.size)],
    [isDir ? '创建时间' : '下载日期', fmtTime(e.createdAt)],
    ['修改时间', fmtTime(e.mtime)],
    ['位置', localAbs(e.path)],
  ];
  $('#drawerFacts').innerHTML = facts.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('');
  $$('#drawerActions [data-op]').forEach((btn) => {
    btn.hidden = btn.dataset.op === 'preview' && !canPreview(e);
    btn.disabled = locked || (partial && btn.dataset.op !== 'delete');
  });
}

/** 操作报的是"状态变了"一类的错（刚被别的窗口删了、刚开始下载）：刷新列表，并同步或关掉抽屉。
 *  要在 toast() 之前调用：抽屉关掉后，放在抽屉里的提示就看不见了。 */
async function afterLocalError(err, entry) {
  if (![404, 409, 423].includes(err.status)) return;
  await loadLocal(local.dir, { quiet: true });
  if (local.drawer?.path !== entry.path) return;
  const fresh = local.entries.find((x) => x.path === entry.path);
  if (!fresh) closeDrawer();
  else {
    local.drawer = fresh;
    renderDrawer();
  }
}

async function removeLocal(entry) {
  const what = entry.isDir ? `文件夹「${entry.name}」及其中所有内容` : `「${entry.name}」`;
  const extra = entry.partial ? '\n任务还没下完，之后会从头下载。' : '';
  if (!window.confirm(`确定删除${what}吗？删除后无法恢复。${extra}`)) return;
  try {
    await api('/api/local/remove', { method: 'POST', body: { path: entry.path } });
    closeDrawer();
    toast(`已删除 ${entry.name}`, 'success');
    await loadLocal(local.dir);
  } catch (err) {
    await afterLocalError(err, entry);
    toast(err.message, 'error', 8000);
  }
}

async function copyLocal(entry, btn) {
  const label = $('.label', btn);
  btn.disabled = true;
  label.textContent = '正在复制…';
  try {
    const r = await api('/api/local/copy', { method: 'POST', body: { path: entry.path } });
    toast(`已创建副本：${r.path.split('/').pop()}`, 'success');
    await loadLocal(local.dir);
  } catch (err) {
    await afterLocalError(err, entry);
    toast(err.message, 'error', 8000);
  } finally {
    label.textContent = '复制副本';
    // 抽屉可能已经关掉或被重新渲染成禁用状态，以它为准
    btn.disabled = false;
    if (local.drawer) renderDrawer();
  }
}

/** 抽屉里的「下载到本地」：交出去之后抽屉留着也没用，关掉；没交出去就留着抽屉提示。 */
async function downloadToLocal(entry, btn) {
  btn.disabled = true;
  try {
    await saveToDevice([entry]);
  } catch (err) {
    await afterLocalError(err, entry);
    toast(err.message, 'error', 8000);
    return;
  } finally {
    btn.disabled = false;
    if (local.drawer) renderDrawer();
  }
  closeDrawer();
}

async function newLocalDir(dir, onDone) {
  const name = window.prompt('新文件夹的名称', '新建文件夹')?.trim();
  if (!name) return;
  try {
    const made = await api('/api/local/mkdir', { method: 'POST', body: { path: dir ? `${dir}/${name}` : name } });
    toast(`已新建文件夹 ${name}`, 'success');
    await onDone(made.path);
  } catch (err) {
    toast(err.message, 'error', 8000);
  }
}

/* ----- 重命名 / 移动：同一个弹窗，改名字、换目录，或两者都改 ----- */
function moverError(message) {
  const el = $('#moverError');
  el.textContent = message;
  el.hidden = !message;
}

function openMover(entry, mode) {
  Object.assign(mover, { entry, mode, dir: parentOf(entry.path) });
  const rename = mode === 'rename';
  $('#moverTitle').textContent = rename ? '重命名' : '移动到…';
  $('#btnMoverOk').textContent = rename ? '重命名' : '移动到这里';
  moverError('');
  const input = $('#moverName');
  input.value = entry.name;
  renderMoverDir();
  openDialog($('#localMover'));
  input.focus();
  // 重命名时只选中主文件名，不选扩展名
  const dot = entry.isDir ? -1 : entry.name.lastIndexOf('.');
  input.setSelectionRange(0, dot > 0 ? dot : entry.name.length);
}

function closeMover() {
  mover.entry = null;
  closeDialog($('#localMover'));
}

/** 目标位置的面包屑和子文件夹列表。 */
async function renderMoverDir() {
  const seq = ++mover.seq;
  $('#moverCrumbs').innerHTML = localCrumbs(mover.dir);
  $('#btnMoverUp').disabled = mover.dir === '';
  const list = $('#moverList');
  list.innerHTML = listState({ text: '正在读取…', loading: true });
  try {
    const data = await api(`/api/local/list?path=${encodeURIComponent(mover.dir)}`);
    if (seq !== mover.seq) return;
    const dirs = data.list.filter((x) => x.isDir && x.path !== mover.entry?.path);
    list.innerHTML = dirs.length
      ? dirs.map((d) => `<a class="mover-dir" href="#" data-dir="${esc(d.path)}" title="${esc(d.path)}"><span class="ico folder">${ICON_FOLDER}</span><span class="fname">${esc(d.name)}</span></a>`).join('')
      : '<div class="mover-empty">这个文件夹里没有子文件夹</div>';
  } catch (err) {
    if (seq !== mover.seq) return;
    list.innerHTML = listState({ ic: 'i-alert', title: err.message, error: true });
  }
}

async function submitMover(event) {
  event.preventDefault();
  const entry = mover.entry;
  if (!entry) return;
  const name = $('#moverName').value.trim();
  const { mode, dir } = mover;
  const to = dir ? `${dir}/${name}` : name;
  if (!name) return moverError('请输入名称');
  if (to === entry.path) return closeMover(); // 什么都没改
  moverError('');
  const ok = $('#btnMoverOk');
  ok.disabled = true;
  try {
    await api('/api/local/move', { method: 'POST', body: { from: entry.path, to } });
  } catch (err) {
    moverError(err.message);
    return;
  } finally {
    ok.disabled = false;
  }
  closeMover();
  closeDrawer();
  toast(mode === 'rename' ? `已重命名为 ${name}` : `已移动到 ${dir ? `${dir}/` : ''}${name}`, 'success');
  local.focusPath = to;
  await loadLocal(local.dir);
}

/* ----- 播放 / 预览 ----- */
function openPreview(entry) {
  // 上一个 / 下一个只在当前列表（筛选、排序之后）里能预览的文件之间切换
  preview.list = sortedLocal().filter(canPreview);
  preview.index = Math.max(0, preview.list.findIndex((x) => x.path === entry.path));
  openDialog($('#previewDialog'));
  renderPreview();
}

function renderPreview() {
  const entry = preview.list[preview.index];
  if (!entry) return;
  const seq = ++preview.seq;
  const kind = kindOf(entry);
  const url = mediaUrl(entry);
  $('#previewTitle').textContent = entry.name;
  const link = $('#btnPvNew');
  link.href = url;
  link.hidden = kind === 'text';
  $('#btnPvPrev').disabled = preview.index <= 0;
  $('#btnPvNext').disabled = preview.index >= preview.list.length - 1;
  $('#pvMeta').textContent = `${preview.index + 1} / ${preview.list.length} · ${typeLabel(entry)} · ${fmtBytes(entry.size)} · ${fmtTime(entry.createdAt)}`;
  // 每次都换成新元素：上一个文件的视频连同缓冲一起丢掉，不会在后台继续占着
  const stage = $('#previewStage');
  stage.innerHTML = '';
  if (kind === 'text') return showText(entry, stage, seq);
  if (kind === 'doc') {
    const frame = document.createElement('iframe');
    frame.title = entry.name;
    frame.src = url;
    stage.append(frame);
    return;
  }
  if (kind === 'image') {
    const img = new Image();
    img.alt = entry.name;
    img.src = url;
    stage.append(img);
    return;
  }
  const media = document.createElement(kind);
  media.controls = true;
  media.autoplay = true;
  if (kind === 'video') media.playsInline = true;
  media.src = url;
  // 浏览器解不了的编码（比如部分 MKV、FLAC）：提示改用本地播放器
  media.addEventListener('error', () => {
    if (seq !== preview.seq) return;
    stage.innerHTML = `<div class="pv-fallback">浏览器无法播放 ${esc(typeLabel(entry))}。<a href="${esc(url)}" target="_blank" rel="noopener">下载文件</a>后可用本地播放器打开</div>`;
  });
  stage.append(media);
}

async function showText(entry, stage, seq) {
  stage.innerHTML = listState({ text: '正在读取…', loading: true });
  try {
    // 只取开头一段：字幕、说明这类文本足够看了，太大的文件也不会卡住页面
    const res = await fetch(mediaUrl(entry), { headers: { Range: `bytes=0-${TEXT_PREVIEW_BYTES - 1}` }, credentials: 'same-origin' });
    if (!res.ok && res.status !== 206) throw new Error(`读取失败（HTTP ${res.status}）`);
    const data = new Uint8Array(await res.arrayBuffer());
    if (seq !== preview.seq) return;
    // 文件比要取的那一段还短时，服务端同样回 206，所以按实际收到的字节数判断有没有被截断
    const truncated = data.byteLength < entry.size;
    const text = decodeText(data, truncated);
    const pre = document.createElement('pre');
    pre.textContent = text.includes('\u0000')
      ? '二进制文件，无法预览'
      : text + (truncated ? `\n\n……（仅显示前 ${fmtBytes(data.byteLength)}）` : '');
    stage.replaceChildren(pre);
  } catch (err) {
    if (seq !== preview.seq) return;
    stage.innerHTML = `<div class="pv-fallback">${esc(err.message)}</div>`;
  }
}

/** 文本解码：优先 UTF-8，不像就按 GBK 试；带 BOM 的 UTF-16 按字节序来。truncated 表示结尾可能截断了一个字符。 */
function decodeText(data, truncated) {
  if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder('utf-16le').decode(data);
  if (data[0] === 0xfe && data[1] === 0xff) return new TextDecoder('utf-16be').decode(data);
  const utf8 = new TextDecoder('utf-8').decode(data);
  let broken = [...utf8].filter((c) => c === '\uFFFD').length;
  // 截断处正好切在一个字中间时，结尾会多出一个替换符：不算编码问题，去掉即可
  if (truncated && broken && utf8.endsWith('\uFFFD')) broken -= 1;
  if (!broken) return truncated ? utf8.replace(/\uFFFD$/, '') : utf8;
  try {
    return new TextDecoder('gbk').decode(data);
  } catch {
    return utf8;
  }
}

function stepPreview(step) {
  const next = preview.index + step;
  if (next < 0 || next >= preview.list.length) return;
  preview.index = next;
  renderPreview();
}

/* ---------- 设置 ---------- */
const NUMERIC = new Set(['port', 'fileConcurrency', 'chunkConcurrency', 'maxConnections', 'chunkSizeMB', 'speedLimitKBps', 'chunkRetries', 'taskRetries', 'apiMinIntervalSec', 'listallMinIntervalSec', 'apiCooldownMin']);

function fillSettings() {
  const s = state.settings;
  if (!s) return;
  const form = $('#settingsForm');
  for (const el of form.elements) {
    const name = el.name;
    if (!name) continue;
    if (name === 'verifyMd5') el.checked = !!s[name];
    else if (name === 'secretKey') el.placeholder = s.secretKeySet ? '已保存，留空保持不变' : '粘贴 SecretKey';
    else if (name === 'password') el.placeholder = s.passwordSet ? '已设置，留空保持不变' : '未设置';
    else if (name in s) el.value = s[name] ?? '';
  }
}

/* 填的数值超出允许范围时，服务端会压回范围内再保存。不说一声的话，看起来就像没保存上。 */
function adjustedNotes(body, saved) {
  const notes = [];
  for (const el of $('#settingsForm').elements) {
    const { name } = el;
    if (!NUMERIC.has(name) || !(name in body) || saved[name] === body[name]) continue;
    const label = el.closest('label').firstChild.textContent.trim();
    // 单文件连接数的上限不是固定的 8，而是由另外两项分出来的
    if (name === 'chunkConcurrency' && saved[name] === Math.floor(saved.maxConnections / saved.fileConcurrency)) {
      notes.push(`「${label}」已改为 ${saved[name]}（最大总连接数 ÷ 同时下载文件数 = ${saved.maxConnections} ÷ ${saved.fileConcurrency}）。`);
    } else {
      notes.push(`「${label}」已改为 ${saved[name]}。`);
    }
  }
  return notes;
}

async function saveSettings(event) {
  event.preventDefault();
  const form = $('#settingsForm');
  const body = {};
  for (const el of form.elements) {
    if (!el.name) continue;
    if (el.name === 'verifyMd5') body.verifyMd5 = el.checked;
    else if (el.value !== '') body[el.name] = NUMERIC.has(el.name) ? Number(el.value) : el.value.trim();
  }
  try {
    const r = await api('/api/settings', { method: 'PATCH', body });
    state.settings = r.settings;
    fillSettings();
    $('#settingsHint').textContent = `已保存。${adjustedNotes(body, r.settings).join('')}${r.needRestart ? '监听地址或端口有变化，需要重启服务才生效。' : ''}`;
    toast('设置已保存', 'success');
  } catch (err) {
    toast(`保存失败：${err.message}`, 'error', 8000);
  }
}

/* ---------- 日志（在设置页内） ---------- */
function pushLogs(lines) {
  const list = state.logs;
  for (const line of lines) {
    const last = list[list.length - 1];
    if (last && last.t === line.t && last.msg === line.msg) continue;
    list.push(line);
  }
  if (list.length > 600) list.splice(0, list.length - 600);
  renderLogs();
  renderLogBadge();
}

function renderLogBadge() {
  const n = state.logs.reduce((c, l) => c + (l.level === 'error' ? 1 : 0), 0);
  const badge = $('#logBadge');
  badge.hidden = n === 0;
  badge.textContent = n > 99 ? '99+' : String(n);
  badge.title = `日志中有 ${n} 条错误`;
}

function renderLogs(full = false) {
  const el = $('#logList');
  const level = $('#logLevel').value;
  const lines = state.logs.filter((l) => level === 'all' || l.level === level);
  if (full || el.childElementCount > lines.length || el.dataset.level !== level) {
    el.dataset.level = level;
    el.innerHTML = '';
  } else {
    while (el.childElementCount > lines.length && el.firstElementChild) el.firstElementChild.remove();
  }
  const fragment = document.createDocumentFragment();
  for (let i = el.childElementCount; i < lines.length; i += 1) {
    const line = lines[i];
    const div = document.createElement('div');
    // 前缀 lv-：避免 warn 级别命中页面里警告框的 .warn 样式
    div.className = `logline lv-${line.level}`;
    const time = new Date(line.t).toLocaleTimeString('zh-CN', { hour12: false });
    div.innerHTML = `<span class="t">${esc(time)}</span> <span class="lvl">${esc(line.level.toUpperCase())}</span>${esc(line.msg)}`;
    fragment.append(div);
  }
  const stick = $('#logAutoScroll').checked && el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  el.append(fragment);
  if (stick || full) el.scrollTop = el.scrollHeight;
  $('#logCount').textContent = lines.length ? `${lines.length} 行` : '';
}

/* ---------- 实时事件 ---------- */
function setConn(online) {
  const el = $('#connState');
  el.classList.toggle('offline', !online);
  el.title = online ? '已连接本地服务' : '与本地服务断开，正在重连…';
}

function connectEvents() {
  const es = new EventSource('/api/events');
  es.onopen = () => setConn(true);
  es.onerror = () => setConn(false);
  const on = (name, fn) =>
    es.addEventListener(name, (e) => {
      try {
        fn(JSON.parse(e.data));
      } catch (err) {
        console.error(`处理事件 ${name} 失败`, err);
      }
    });
  on('tasks', (list) => {
    state.tasks = new Map(list.map((t) => [t.id, t]));
    renderTasks();
  });
  on('task', (task) => {
    const before = state.tasks.get(task.id)?.status;
    if (task.removed) state.tasks.delete(task.id);
    else state.tasks.set(task.id, task);
    renderTasks();
    // 任务开始下载、完成、暂停或被移除时，下载目录里的文件会跟着变：本地页开着就悄悄刷新一下
    if (before !== task.status) scheduleLocalRefresh();
  });
  on('stats', (stats) => {
    state.stats = stats;
    renderTasks();
    renderAlerts();
  });
  on('auth', (auth) => {
    state.auth = auth;
    renderAuth();
    renderAlerts();
  });
  on('api', (apiState) => {
    state.api = apiState;
    $('#apiCalls').textContent = apiState.callsLastHour ?? 0;
    renderAlerts();
  });
  on('settings', (settings) => {
    state.settings = settings;
    fillSettings();
    renderAuth();
    renderTasks(); // 重试次数上限变了，队尾的归属和备注也跟着变
  });
  on('log', (line) => pushLogs([line]));
  on('expand', (job) => {
    state.expansions.set(job.id, job);
    if (job.done) {
      const skipped = job.skippedDownloaded ? `，跳过 ${job.skippedDownloaded} 个已下载` : '';
      if (job.error) toast(`展开文件夹失败：${job.error}`, 'error', 8000);
      else if (job.found === 0) toast('文件夹里没有文件', 'info');
      else toast(`文件夹展开完成：${job.found} 个文件，新增 ${job.added} 个任务${skipped}`, 'success');
    }
  });
}

/* ---------- 事件绑定 ---------- */
async function handleStateAction(btn) {
  const act = btn.dataset.act;
  if (act === 'goauth') return openAuth();
  if (act === 'retry') return loadFiles(state.dir, { refresh: true });
  if (act === 'mkdir') {
    btn.disabled = true;
    btn.textContent = '正在创建…';
    try {
      await api('/api/files/mkdir', { method: 'POST', body: { path: appFolder() } });
      toast('应用目录已创建', 'success');
      loadFiles(appFolder(), { refresh: true });
    } catch (err) {
      toast(`创建失败：${err.message}`, 'error', 8000);
      btn.disabled = false;
      btn.textContent = '创建应用目录';
    }
  }
  return undefined;
}

function bind() {
  $('#tabs').addEventListener('click', (e) => {
    const tab = e.target.closest('.tab');
    if (tab) showTab(tab.dataset.tab);
  });
  $('#settingsTabs').addEventListener('click', (e) => {
    const tab = e.target.closest('.subtab');
    if (!tab) return;
    state.pane = tab.dataset.pane;
    renderPanes();
  });

  /* 授权弹窗 */
  $('#accountChip').addEventListener('click', openAuth);
  $('#btnCloseAuth').addEventListener('click', closeAuth);
  const dlg = $('#authDialog');
  // 点遮罩关闭：弹窗本身没有内边距，点到 dialog 元素只可能是点到遮罩
  dlg.addEventListener('click', (e) => {
    if (e.target === dlg) closeAuth();
  });
  dlg.addEventListener('close', () => document.body.classList.remove('dialog-open'));
  $$('[data-auth="start"]').forEach((b) =>
    b.addEventListener('click', () => {
      if (b.id === 'btnReauth') state.reauthFlow = true;
      startDeviceAuth();
    }),
  );
  $('#btnGoSettings').addEventListener('click', () => {
    closeAuth();
    showTab('settings');
  });
  $('#btnCancelAuth').addEventListener('click', async () => {
    try {
      state.auth = (await api('/api/auth/device/cancel', { method: 'POST' })).auth;
      renderAuth();
    } catch (err) {
      toast(err.message, 'error');
    }
  });
  $('#qrImg').addEventListener('error', (e) => {
    const img = e.currentTarget;
    const fallback = state.auth?.device?.qrcodeUrl;
    // 代理取图失败时，直接加载百度提供的二维码地址
    if (!img.dataset.fallback && fallback) {
      img.dataset.fallback = '1';
      img.src = fallback;
    } else {
      img.hidden = true;
      $('#qrFallback').hidden = false;
    }
  });
  const authCall = async (path, okMessage) => {
    try {
      state.auth = (await api(path, { method: 'POST' })).auth;
      renderAuth();
      if (okMessage) toast(okMessage, 'success');
    } catch (err) {
      toast(err.message, 'error', 8000);
    }
  };
  $('#btnRefreshAccount').addEventListener('click', () => authCall('/api/auth/account/refresh', '账号信息已更新'));
  $('#btnRefreshToken').addEventListener('click', () => authCall('/api/auth/refresh', '令牌已刷新'));
  $('#btnUnlink').addEventListener('click', () => {
    if (window.confirm('确定要删除本机保存的授权令牌吗？下载队列会暂停，直到重新授权。')) authCall('/api/auth/logout', '已解除本机绑定');
  });
  $('#codeAuthLink').addEventListener('click', async (e) => {
    e.preventDefault();
    try {
      window.open((await api('/api/auth/code/url')).url, '_blank', 'noopener');
    } catch (err) {
      toast(err.message, 'error');
    }
  });
  $('#btnExchangeCode').addEventListener('click', async () => {
    try {
      state.auth = (await api('/api/auth/code/exchange', { method: 'POST', body: { code: $('#codeInput').value } })).auth;
      $('#codeInput').value = '';
      renderAuth();
    } catch (err) {
      toast(`换取令牌失败：${err.message}`, 'error', 8000);
    }
  });
  // 头像加载失败（离线、被拦截）时换成占位图标；error 事件不冒泡，用捕获监听
  document.addEventListener(
    'error',
    (e) => {
      if (e.target instanceof HTMLImageElement && e.target.classList.contains('avatar')) {
        state.badAvatars.add(e.target.src);
        renderAuth();
      }
    },
    true,
  );

  /* 文件 */
  $('#btnUp').addEventListener('click', () => state.parent && loadFiles(state.parent));
  $('#crumbs').addEventListener('click', (e) => {
    const a = e.target.closest('a[data-dir]');
    if (!a) return;
    // 面包屑是 <a>：不阻止默认行为的话，浏览器会整页跳到网盘路径（服务端没有这个页面，只会返回 404）
    e.preventDefault();
    loadFiles(a.dataset.dir);
  });
  $('#sortKey').addEventListener('change', (e) => {
    state.sort.key = e.target.value;
    renderFiles();
  });
  $('#sortDir').addEventListener('click', (e) => {
    state.sort.dir *= -1;
    e.currentTarget.textContent = state.sort.dir === 1 ? '↑' : '↓';
    renderFiles();
  });
  $('#btnRefreshFiles').addEventListener('click', () => loadFiles(state.dir, { refresh: true }));
  $('#fileWrap').addEventListener('click', async (e) => {
    const actionBtn = e.target.closest('[data-act]');
    const row = e.target.closest('.frow[data-fsid]');
    if (!row) {
      // 加载/空/错误状态里的按钮
      if (actionBtn) await handleStateAction(actionBtn);
      return;
    }
    const entry = entryOf(row.dataset.fsid);
    if (!entry) return;
    if (actionBtn?.dataset.act === 'download') return downloadEntries([entry]);
    // 点名称：文件夹进入，文件勾选
    if (!e.target.closest('.c-name')) return;
    if (entry.isdir) loadFiles(entry.path);
    else setSelected(entry.fsId, !state.selected.has(entry.fsId));
  });
  $('#fileWrap').addEventListener('change', (e) => {
    if (e.target.type !== 'checkbox') return;
    if (e.target.id === 'checkAll') {
      state.selected.clear();
      if (e.target.checked) for (const entry of state.files) state.selected.add(entry.fsId);
      renderFiles();
      return;
    }
    const row = e.target.closest('.frow[data-fsid]');
    if (row) setSelected(row.dataset.fsid, e.target.checked);
  });
  $('#btnDownloadSelected').addEventListener('click', () => downloadEntries(state.files.filter((e) => state.selected.has(e.fsId))));
  $('#btnClearSelection').addEventListener('click', () => {
    state.selected.clear();
    renderFiles();
  });

  /* 文件：已下载过时的重新下载询问 */
  const redownloadDlg = $('#redownloadDialog');
  const settleRedownload = (choice) => {
    const resolve = pendingRedownload;
    pendingRedownload = null;
    resolve?.(choice);
  };
  // Esc：自己关弹窗并落定取消，不依赖 close 事件（实测内嵌浏览器按 Esc 只触发 cancel）
  redownloadDlg.addEventListener('cancel', (e) => {
    e.preventDefault();
    closeDialog(redownloadDlg);
    settleRedownload('cancel');
  });
  redownloadDlg.addEventListener('click', (e) => {
    if (e.target === redownloadDlg || e.target.closest('[data-close]')) {
      closeDialog(redownloadDlg);
      return settleRedownload('cancel');
    }
    const btn = e.target.closest('[data-redownload]');
    if (!btn) return;
    closeDialog(redownloadDlg);
    settleRedownload(btn.dataset.redownload);
  });
  redownloadDlg.addEventListener('close', () => {
    syncDialogOpen();
    settleRedownload('cancel');
  });

  /* 任务：筛选、排序 */
  $('#taskFilter').addEventListener('change', (e) => {
    state.taskView.filter = e.target.value;
    // renderTasks 会把不在筛选结果里的任务移出选择，避免对看不见的任务执行批量操作
    renderTasks();
  });
  $('#taskSearch').addEventListener('input', (e) => {
    state.taskView.query = e.target.value;
    renderTasks();
  });
  $('#taskSort').addEventListener('change', (e) => setTaskSort(e.target.value));
  $('#taskSortDir').addEventListener('click', () => {
    state.taskView.sortDir *= -1;
    renderTaskTools();
    renderTasks();
  });
  $('#btnClearTaskFilter').addEventListener('click', () => {
    Object.assign(state.taskView, { filter: 'all', query: '' });
    $('#taskFilter').value = 'all';
    $('#taskSearch').value = '';
    renderTasks();
  });

  /* 任务：排序表头 + 行操作 + 勾选 */
  $('#taskWrap').addEventListener('click', (e) => {
    const th = e.target.closest('.th[data-sort]');
    if (th) return setTaskSort(th.dataset.sort);
    const row = e.target.closest('.trow');
    if (!row) return;
    const id = row.dataset.id;
    const btn = e.target.closest('[data-act]');
    if (btn) return taskAction(id, btn.dataset.act);
    // 点文件名勾选；复选框自身由 change 事件处理，这里跳过免得切两次
    if (e.target.closest('.c-chk') || !e.target.closest('.c-name')) return;
    if (String(window.getSelection?.() ?? '')) return; // 拖拽选中文字时不算点击
    // Shift+点击：从上次点的任务到这一次，整段设为相同状态
    const anchor = state.taskAnchor;
    if (e.shiftKey && anchor && anchor !== id) {
      const from = state.taskOrder.indexOf(anchor);
      const to = state.taskOrder.indexOf(id);
      if (from >= 0 && to >= 0) {
        const on = !state.taskSel.has(id);
        for (const x of state.taskOrder.slice(Math.min(from, to), Math.max(from, to) + 1)) setTaskSelected(x, on);
        return;
      }
    }
    setTaskSelected(id, !state.taskSel.has(id));
    state.taskAnchor = id;
  });
  $('#taskWrap').addEventListener('change', (e) => {
    if (e.target.type !== 'checkbox') return;
    if (e.target.id === 'taskCheckAll') {
      state.taskSel.clear();
      if (e.target.checked) for (const id of state.taskOrder) state.taskSel.add(id);
      rowMap.forEach(applyRowSelection);
      renderTaskSelection();
      return;
    }
    const row = e.target.closest('.trow');
    if (row) {
      setTaskSelected(row.dataset.id, e.target.checked);
      state.taskAnchor = row.dataset.id;
    }
  });
  $('#taskSelbar').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-bulk]');
    if (!btn || btn.disabled) return;
    if (btn.dataset.bulk === 'clear') clearTaskSelection();
    else bulkTaskAction(btn.dataset.bulk);
  });
  $('#btnPauseAll').addEventListener('click', () => taskAction(null, 'pauseAll'));
  $('#btnResumeAll').addEventListener('click', () => taskAction(null, 'resumeAll'));
  $('#btnClearFinished').addEventListener('click', () => taskAction(null, 'clearFinished'));
  $('#btnOpenDir').addEventListener('click', () => api('/api/open-downloads', { method: 'POST' }).catch((err) => toast(err.message, 'error')));
  $('#queueAlert').addEventListener('click', (e) => {
    if (e.target.closest('[data-act="goauth"]')) openAuth();
  });

  /* 本地：工具栏 */
  $('#btnLocalUp').addEventListener('click', () => local.parent !== null && loadLocal(local.parent));
  $('#localCrumbs').addEventListener('click', (e) => {
    const a = e.target.closest('a[data-dir]');
    if (!a) return;
    e.preventDefault(); // 面包屑是 <a>，不阻止的话浏览器会整页跳到这个地址
    loadLocal(a.dataset.dir);
  });
  $('#localFilter').addEventListener('change', (e) => {
    local.filter = e.target.value;
    renderLocal();
  });
  $('#localSortKey').addEventListener('change', (e) => {
    // 每个字段有自己的默认方向（大小、日期从大到小），升降序按钮负责翻转
    local.sortKey = e.target.value;
    local.sortDir = LOCAL_SORT_DIR[local.sortKey];
    renderLocalSort();
    renderLocal();
  });
  $('#localSortDir').addEventListener('click', () => {
    local.sortDir *= -1;
    renderLocalSort();
    renderLocal();
  });
  $('#btnLocalRefresh').addEventListener('click', () => loadLocal(local.dir));
  $('#btnLocalNewDir').addEventListener('click', () => newLocalDir(local.dir, () => loadLocal(local.dir)));
  $('#btnLocalOpen').addEventListener('click', () =>
    api('/api/local/open', { method: 'POST', body: { path: local.dir } }).catch((err) => toast(err.message, 'error')),
  );

  /* 本地：列表 */
  $('#localWrap').addEventListener('click', (e) => {
    const row = e.target.closest('.lrow[data-path]');
    if (!row) {
      // 空状态 / 错误状态里的按钮
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (act === 'local-refresh') loadLocal(local.dir);
      if (act === 'local-clear-filter') {
        local.filter = 'all';
        $('#localFilter').value = 'all';
        renderLocal();
      }
      return;
    }
    const entry = local.entries.find((x) => x.path === row.dataset.path);
    if (!entry) return;
    if (e.target.closest('[data-act="drawer"]')) return openDrawer(entry);
    if (!e.target.closest('.c-name')) return;
    // 点名称：文件夹进入；能预览的文件直接播放 / 预览；其余的打开详情
    if (entry.isDir) loadLocal(entry.path);
    else if (canPreview(entry)) openPreview(entry);
    else openDrawer(entry);
  });
  $('#localWrap').addEventListener('change', (e) => {
    if (e.target.type !== 'checkbox') return;
    // 全选只管当前列表里看得见、也勾得了的条目
    if (e.target.id === 'localCheckAll') {
      local.sel.clear();
      if (e.target.checked) for (const entry of sortedLocal()) if (!entry.partial) local.sel.add(entry.path);
      renderLocal();
      return;
    }
    const row = e.target.closest('.lrow[data-path]');
    if (row) setLocalSelected(row.dataset.path, e.target.checked);
  });
  $('#btnLocalDownload').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      await saveToDevice(local.entries.filter((entry) => local.sel.has(entry.path)));
    } catch (err) {
      toast(err.message, 'error', 8000);
      return;
    } finally {
      btn.disabled = false;
    }
    local.sel.clear();
    renderLocal();
  });
  $('#btnLocalClearSelection').addEventListener('click', () => {
    local.sel.clear();
    renderLocal();
  });

  /* 本地：抽屉里的操作 */
  $('#btnCloseDrawer').addEventListener('click', closeDrawer);
  $('#localDrawer').addEventListener('click', (e) => {
    // 点遮罩关闭：抽屉本身没有内边距，点到 dialog 元素只可能是点到遮罩
    if (e.target === e.currentTarget) closeDrawer();
  });
  $('#localDrawer').addEventListener('close', syncDialogOpen);
  $('#drawerActions').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-op]');
    const entry = local.drawer;
    if (!btn || btn.disabled || !entry) return;
    const op = btn.dataset.op;
    if (op === 'preview') openPreview(entry);
    else if (op === 'download') downloadToLocal(entry, btn);
    else if (op === 'rename') openMover(entry, 'rename');
    else if (op === 'move') openMover(entry, 'move');
    else if (op === 'copy') copyLocal(entry, btn);
    else if (op === 'delete') removeLocal(entry);
  });

  /* 本地：重命名 / 移动 */
  $('#moverForm').addEventListener('submit', submitMover);
  $('#localMover').addEventListener('click', (e) => {
    if (e.target === e.currentTarget || e.target.closest('[data-close]')) return closeMover();
    const a = e.target.closest('a[data-dir]');
    if (a) {
      e.preventDefault();
      mover.dir = a.dataset.dir;
      moverError('');
      renderMoverDir();
    }
  });
  $('#moverName').addEventListener('input', () => moverError(''));
  $('#btnMoverUp').addEventListener('click', () => {
    mover.dir = parentOf(mover.dir);
    moverError('');
    renderMoverDir();
  });
  $('#btnMoverNewDir').addEventListener('click', () =>
    newLocalDir(mover.dir, (rel) => {
      mover.dir = rel;
      renderMoverDir();
    }),
  );

  /* 本地：播放 / 预览 */
  $('#btnClosePreview').addEventListener('click', () => closeDialog($('#previewDialog')));
  $('#previewDialog').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeDialog(e.currentTarget);
  });
  $('#previewDialog').addEventListener('close', () => {
    preview.seq += 1; // 让还没返回的读取作废
    $('#previewStage').replaceChildren(); // 关掉就停掉播放、丢掉缓冲
    syncDialogOpen();
  });
  $('#btnPvPrev').addEventListener('click', () => stepPreview(-1));
  $('#btnPvNext').addEventListener('click', () => stepPreview(1));

  /* 设置与日志 */
  $('#settingsForm').addEventListener('submit', saveSettings);
  $('#logLevel').addEventListener('change', () => renderLogs(true));
  $('#btnClearLogs').addEventListener('click', () => {
    state.logs = [];
    renderLogs(true);
    renderLogBadge();
  });
  $('#loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/login', { method: 'POST', body: { password: $('#loginPassword').value } });
      window.location.reload();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  setInterval(() => {
    tickCountdown();
    renderAlerts();
  }, 1000);
}

/* ---------- 启动 ---------- */
async function init() {
  bind();
  setConn(false);
  try {
    const s = await api('/api/state');
    state.auth = s.auth;
    state.api = s.api;
    state.settings = s.settings;
    state.stats = s.stats;
    state.loopbackOnly = s.loopbackOnly;
    state.tasks = new Map(s.tasks.map((t) => [t.id, t]));
    state.logs = s.logs ?? [];
    $('#apiCalls').textContent = s.api.callsLastHour ?? 0;
    // 先记录"本来就已授权"，避免 renderAuth 把页面加载误判成刚授权成功而弹提示
    state.wasAuthorized = !!s.auth.authorized;
    fillSettings();
    renderAuth();
    renderTaskTools();
    renderTasks();
    renderAlerts();
    renderPanes();
    renderLogs(true);
    renderLogBadge();
    connectEvents();
    if (s.auth.authorized) {
      showTab(s.tasks.some((t) => ['downloading', 'queued'].includes(t.status)) ? 'tasks' : 'files');
    } else {
      // 未授权：直接把授权界面摆到用户面前
      showTab('files');
      openAuth();
    }
  } catch (err) {
    if (err.code === 'LOGIN') {
      $('#loginMask').hidden = false;
      $('#loginPassword').focus();
      return;
    }
    toast(`无法连接本地服务：${err.message}`, 'error', 10000);
  }
}

init();
