'use strict';
/**
 * MediaPlayer Windows 客户端 —— 渲染进程
 * 键位（r6 精简：只保留以下按键）：
 *   空格       显示信息栏（VOD 时暂停/播放）
 *   ↑ / ↓      上一个/下一个频道（设置里可反转）
 *   ←          节目单：未打开时打开（屏幕右侧）；节目单显示时 ← 无动作；VOD 且信息栏显示时倒退
 *   →          弹出频道列表（焦点在分组列表）；分组 → 进频道列；频道列 → 无动作
 *               ← 频道列返回分组列表；分组列表再按 ← 收起频道列表
 *               节目单显示时 → 退出节目单
 *   鼠标左键   单击视频区域显示信息栏；VOD 时切换暂停
 *   鼠标右键   单击弹出/收起设置菜单
 *   F11 / 双击 切换全屏；全屏时 Esc 退出全屏
 *   面板内      ↑↓ 选择 · 回车/空格 确认 · ← 返回/关闭 · Esc 关闭
 */
(function () {
  const $ = (id) => document.getElementById(id);

  // ───────────────────────────── 元素引用 ─────────────────────────────
  const el = {
    videoLayer: $('videoLayer'), video: $('video'), videoPlaceholder: $('videoPlaceholder'),
    globalProgress: $('globalProgress'), globalProgressFill: $('globalProgressFill'),
    buffering: $('buffering'), bufferingText: $('bufferingText'),
    channelInput: $('channelInput'), channelInputText: $('channelInputText'),
    edgeLeft: $('edgeLeft'), edgeRight: $('edgeRight'), btnOsdChannels: $('btnOsdChannels'), btnOsdEpg: $('btnOsdEpg'), btnOsdLive: $('btnOsdLive'),
    announcementBar: $('announcementBar'), announcementText: $('announcementText'),
    timeOverlay: $('timeOverlay'), timeDate: $('timeDate'), timeClock: $('timeClock'),
    osd: $('osd'), osdNum: $('osdNum'), osdLogo: $('osdLogo'), osdName: $('osdName'),
    osdLineInfo: $('osdLineInfo'), osdInfo: $('osdInfo'), osdEpg: $('osdEpg'), osdNextEpg: $('osdNextEpg'),
    osdProgress: $('osdProgress'), osdProgressFill: $('osdProgressFill'),
    vodControl: $('vodControl'), btnVodPlay: $('btnVodPlay'), vodCur: $('vodCur'), vodSeek: $('vodSeek'), vodTotal: $('vodTotal'),
    btnAudio: $('btnAudio'), btnSubtitle: $('btnSubtitle'),
    zappingMenu: $('zappingMenu'), groupList: $('groupList'), channelList: $('channelList'),
    epgMenu: $('epgMenu'), epgList: $('epgList'), epgEmpty: $('epgEmpty'), epgLoading: $('epgLoading'),
    settingsMenu: $('settingsMenu'), settingsList: $('settingsList'), settingsFlyout: $('settingsFlyout'), settingsVersion: $('settingsVersion'),
    lineMenu: $('lineMenu'), lineMenuTitle: $('lineMenuTitle'), lineList: $('lineList'),
    trackMenu: $('trackMenu'), trackMenuTitle: $('trackMenuTitle'), trackList: $('trackList'),
    exitDialog: $('exitDialog'), aboutDialog: $('aboutDialog'), aboutList: $('aboutList'),
    serverDialog: $('serverDialog'), serverInput: $('serverInput'), serverLocation: $('serverLocation'),
    serverError: $('serverError'), serverCancel: $('serverCancel'), serverSave: $('serverSave'),
    m3uDialog: $('m3uDialog'), m3uInput: $('m3uInput'), m3uError: $('m3uError'), m3uPick: $('m3uPick'),
    m3uServerBtn: $('m3uServerBtn'), m3uCancel: $('m3uCancel'), m3uOk: $('m3uOk'),
    splash: $('splash'), splashImg: $('splashImg'), splashVideo: $('splashVideo'), splashSkip: $('splashSkip'), splashSkipSec: $('splashSkipSec'),
    authScreen: $('authScreen'), authStatus: $('authStatus'), authSpinner: $('authSpinner'),
    authQrCard: $('authQrCard'), authQrImg: $('authQrImg'), authQrUrl: $('authQrUrl'),
    authVersion: $('authVersion'), authDirectBtn: $('authDirectBtn'), authRetryBtn: $('authRetryBtn'), authM3uBtn: $('authM3uBtn'),
    toast: $('toast'), pipExit: $('pipExit')
  };

  // ───────────────────────────── 常量 ─────────────────────────────
  const SCALE_ORDER = [0, 5, 1, 4, 3, 2];
  const SCALE_NAMES = { 0: '原始比例', 5: '铺满全屏', 1: '强制16:9', 4: '强制16:10', 3: '强制4:3', 2: '放大裁剪' };
  const DECODER_NAMES = ['自动识别', '强制硬解', '强制软解'];
  const CORE_NAMES = ['自动选择', 'GPU Next', 'GPU'];
  const TIME_NAMES = ['隐藏', '常显', '整点', '半点'];
  const PROGRESS_NAMES = ['关闭', '顶部', '底部'];
  const ONOFF = ['关闭', '开启'];
  const QQ_GROUP_URL = 'https://qm.qq.com/q/L2eqy7gkoM';
  const OSD_HIDE_MS = 5000;
  const ZAP_HIDE_MS = 15000;
  const PANEL_MOUSE_HIDE_MS = 2000; // 纯鼠标：鼠标离开面板后 2 秒自动收起
  const EDGE_HOVER_MS = 2000;        // 左右边缘热区需要停留的时间，避免鼠标滑过就弹出面板
  const EDGE_REOPEN_COOLDOWN_MS = 700; // 面板刚收起后的冷却时间，避免鼠标贴边时反复弹出
  const WHEEL_STEP = 40;            // 滚轮累计阈值（鼠标一格约 100~120，触控板为小步长累积）
  const MAX_AUTO_SKIPS = 5;

  // ───────────────────────────── 状态 ─────────────────────────────
  const S = {
    version: '', prefs: {}, deviceId: '', hostname: '', mainStarted: false,
    authVisible: true, authState: null, authData: null, qr: { url: '', dataUrl: '' },
    serverUrl: '', serverUrls: [], serverName: '', planName: '', expiresAt: '', clientId: 0,
    groups: [], groupChannels: new Map(), channels: [], filtered: [],
    currentGroupId: 0, currentIndex: -1, currentChannelId: -1, currentLineIndex: 0, currentMem: null,
    isVod: false, catchup: null, coreRetryLevel: 0, skipCount: 0, playGen: 0,
    osdVisible: false, osdInfoText: '', osdTimer: null, connectTimer: null, autoSkipTimer: null,
    epgCache: new Map(), epgList: [], currentEpgPrograms: [], epgLoading: false, epgChannelId: -1,
    activePanel: null,
    zFocus: 'channels', zGroupIndex: 0, zChannelIndex: 0, zGroupTimer: null, zHideTimer: null,
    epgFocus: 0, settingsFocus: 0, settingsFlyout: null, settingsFlyoutAnchor: null, settingsFlyoutTimer: null, settingsFlyoutCloseTimer: null, settingsAnchor: null, mouseX: null, mouseY: null,
    lineFocus: 0, trackFocus: 0, trackType: 'audio', exitFocus: 0,
    settingsItems: [], aboutData: null,
    vodSeeking: false, vodCur: 0, vodDur: 0, seekHold: null, seekTimer: null,
    splashShown: false, splashResolve: null,
    channelInputBuf: '', channelInputTimer: null,
    announcement: '', announcementInterval: 0, marqueeRunning: false, marqueeTimer: null, marqueeHideTimer: null,
    tickTimer: null, playStartTs: 0, pendingLastChannelId: -1, userSwitched: false,
    okDownTime: 0, okLongFired: false, okTimer: null, toastTimer: null,
    retryAction: null, // 认证页"立即重试"行为
    paused: false, replayTimer: null,
    stopped: false, // 空格键“停止播放”后的状态（再按一次恢复播放）
    pipMode: false, // 迷你小窗模式
    m3uMode: false, m3uSource: '', m3uLoading: false, // M3U 播放列表模式（本地文件 / 订阅链接）
    m3uEpgUrls: [], m3uEpg: null, m3uEpgPromise: null, // M3U 头部 x-tvg-url 节目单源（按顺序回退匹配）
    panelHideTimer: null, // 鼠标离开面板后的自动收起定时器
  edgeTimer: null, // 边缘热区停留计时器
  panelClosedAt: 0, // 最近一次面板收起时间（用于边缘热区冷却）
    wheelAccum: 0, wheelTimer: null // 鼠标滚轮累计/防抖
  };

  // ───────────────────────────── 工具函数 ─────────────────────────────
  function pad3(n) { return String(n).padStart(3, '0'); }
  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function formatHMS(sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  function parseLocalTime(str) {
    // 与 Android 端一致：按本地时间解析 "yyyy-MM-dd'T'HH:mm:ss"（忽略末尾 Z）
    if (!str) return null;
    const clean = String(str).trim().replace(/Z$/i, '').replace(/\+.*$/, '');
    const d = new Date(clean);
    return isNaN(d.getTime()) ? null : d;
  }
  function hhmm(str) {
    const d = parseLocalTime(str);
    if (!d) return String(str || '').slice(11, 16) || String(str || '');
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
  function toast(msg, ms = 2400) {
    el.toast.textContent = msg;
    el.toast.classList.remove('hidden');
    clearTimeout(S.toastTimer);
    S.toastTimer = setTimeout(() => el.toast.classList.add('hidden'), ms);
  }
  function log(...args) { try { console.log('[MP]', ...args); } catch (_) { /* ignore */ } }

  async function api(pathName, opts) {
    const r = await mp.api(pathName, opts || {});
    if (!r || !r.ok) {
      const err = new Error((r && (r.error || `HTTP ${r.status}`)) || 'network error');
      err.status = r && r.status; err.response = r;
      throw err;
    }
    return r.json || {};
  }

  async function setPref(key, value) {
    S.prefs[key] = value;
    applyPrefs();
    try { await mp.prefsSet(key, value); } catch (e) { log('prefsSet failed', e); }
  }

  function currentChannel() { return S.channels[S.currentIndex] || null; }
  function getLines(ch) {
    if (!ch) return [];
    if (Array.isArray(ch.lines) && ch.lines.length) return ch.lines;
    if (ch.stream_url) {
      return [{
        stream_url: ch.stream_url, stream_type: ch.stream_type || 'hls', content_type: '',
        user_agent: ch.user_agent || '', custom_headers: ch.custom_headers || '',
        support_catchup: !!ch.support_catchup, catchup_days: ch.catchup_days || 0
      }];
    }
    return [];
  }
  function absUrl(u) {
    const s = String(u || '').trim();
    if (!s) return '';
    if (/^https?:\/\//i.test(s)) return s;
    const base = S.serverUrl.replace(/\/+$/, '');
    return s.startsWith('/') ? base + s : `${base}/${s}`;
  }

  // 动态 EPG 进度（对齐 Channel.getDynamicEpgPercent）
  function dynamicPercent(ch) {
    if (!ch) return 0;
    const currentEpg = ch.current_epg || '';
    if (!currentEpg) return ch.epg_percent || 0;
    try {
      const timeRange = currentEpg.split(' ')[0];
      const times = timeRange.split('-');
      if (times.length === 2) {
        const sp = times[0].split(':'), ep = times[1].split(':');
        if (sp.length === 2 && ep.length === 2) {
          const startMin = parseInt(sp[0], 10) * 60 + parseInt(sp[1], 10);
          const endMin = parseInt(ep[0], 10) * 60 + parseInt(ep[1], 10);
          const now = new Date();
          const curMin = now.getHours() * 60 + now.getMinutes();
          const cross = endMin < startMin;
          const total = cross ? (1440 - startMin) + endMin : endMin - startMin;
          let elapsed;
          if (cross) elapsed = curMin < startMin ? (1440 - startMin) + curMin : curMin - startMin;
          else elapsed = curMin - startMin;
          if (elapsed >= 0 && elapsed <= total) {
            if (total === 0) return 100;
            return clamp(Math.trunc((elapsed / total) * 100), 0, 100);
          }
          return elapsed > total ? 100 : 0;
        }
      }
    } catch (_) { /* ignore */ }
    return ch.epg_percent || 0;
  }

  // ───────────────────────────── 媒体引擎 ─────────────────────────────
  const engine = new MediaEngine(null, {
    onPlaying: onEnginePlaying,
    onBuffering: (on) => { if (on) showBuffering(S.osdInfoText && S.osdInfoText.startsWith('连接中') ? S.osdInfoText : '缓冲中...'); else hideBuffering(); },
    onError: (kind, detail) => onEngineError(kind, detail),
    onEnded: onEngineEnded,
    onTime: onTimeUpdate,
    onMeta: onMeta,
    onTracksChanged: () => updateTrackButtons(),
    onQuality: (info) => { if (!isSeekable()) { S.osdInfoText = info; updateOsdInfo(); } },
    onPause: (paused) => { S.paused = !!paused; if (isSeekable()) updateVodInfo(); }
  });

  // ───────────────────────────── 启动 ─────────────────────────────
  async function boot() {
    const b = await mp.bootstrap();
    S.version = b.version; S.prefs = b.prefs || {}; S.deviceId = b.deviceId;
    S.serverUrl = b.serverUrl; S.serverUrls = b.serverUrls || []; S.serverName = b.serverName || '';
    S.planName = b.planName || ''; S.expiresAt = b.expiresAt || ''; S.hostname = b.hostname || '';
    S.pendingLastChannelId = b.lastChannelId; S.lastGroupId = b.lastGroupId;
    el.authVersion.textContent = b.version;
    el.settingsVersion.textContent = 'v' + b.version;

    applyPrefs();
    bindUiEvents();
    mp.auth.onState(onAuthState);
    mp.auth.onServerChanged((s) => {
      S.serverUrl = s.serverUrl; S.serverUrls = s.serverUrls || [];
      S.epgCache.clear();
    });
    mp.win.onFullscreen((fs) => {
      document.body.classList.toggle('is-fullscreen', !!fs);
    });
    if (mp.win.onPip) mp.win.onPip((on) => setPipUi(on));

    startTicker();
    onAuthState(b.auth || { type: 'waiting', message: '正在连接服务器...', showQr: true });
  }

  // ───────────────────────────── 认证界面 ─────────────────────────────
  async function onAuthState(state) {
    if (!state) return;
    S.authState = state;
    if (state.type === 'm3u') {
      S.authData = null;
      S.clientId = 0;
      hideAuthScreen();
      await startM3U(state.source || '');
      return;
    }
    if (state.type === 'success') {
      S.authData = state.data;
      S.clientId = state.data.clientId || 0;
      hideAuthScreen();
      await startMain(state.data);
      return;
    }
    showAuthScreen(state);
  }

  function showAuthScreen(state) {
    S.authVisible = true; S.mainStarted = false;
    S.m3uMode = false; S.m3uLoading = false;
    stopPlaybackAndTimers();
    closeAllPanels();
    hideOsd(); hideBuffering();
    el.splash.classList.add('hidden');
    el.authScreen.classList.remove('hidden');
    const needSpinner = ['waiting', 'pending', 'maintenance', 'reconnect', 'all_failed'].includes(state.type);
    el.authSpinner.classList.toggle('hidden', !needSpinner);
    el.authStatus.textContent = state.message || '';
    el.authStatus.style.color = (state.type === 'rejected' || state.type === 'banned') ? '#FF8A8A' : '';
    S.retryAction = state.type; // waiting/pending: 立即重试 = 重启认证流程
    const showQr = !!state.showQr;
    el.authQrCard.classList.toggle('hidden', !showQr);
    el.authDirectBtn.classList.toggle('hidden', state.type === 'pending');
    if (showQr) refreshQr();
  }

  function hideAuthScreen() {
    S.authVisible = false;
    el.authScreen.classList.add('hidden');
  }

  async function refreshQr() {
    try {
      const q = await mp.auth.qr();
      if (q && q.dataUrl) {
        S.qr = q;
        el.authQrImg.src = q.dataUrl;
        el.authQrUrl.textContent = q.url;
      }
    } catch (e) { log('qr failed', e); }
  }

  // ───────────────────────────── 主界面启动 / 数据加载 ─────────────────────────────
  async function startMain(data) {
    if (S.mainStarted) stopPlaybackAndTimers();
    S.mainStarted = true;
    S.m3uMode = false; S.m3uSource = '';
    S.groups = []; S.groupChannels.clear(); S.channels = []; S.filtered = [];
    S.currentIndex = -1; S.currentChannelId = -1; S.currentLineIndex = 0; S.currentMem = null;
    S.currentEpgPrograms = []; S.epgList = []; S.epgCache.clear();
    S.catchup = null; S.coreRetryLevel = 0; S.skipCount = 0;
    S.userSwitched = false;

    // 公告
    S.announcement = (data.announcement || '').trim();
    S.announcementInterval = data.announcementInterval || 0;
    clearTimeout(S.marqueeTimer); clearTimeout(S.marqueeHideTimer);
    el.announcementBar.classList.add('hidden'); S.marqueeRunning = false;

    await showSplashIfNeeded(data);

    triggerMarquee();
    await loadData();
  }

  // ───────────────────────────── M3U 播放列表模式 ─────────────────────────────
  // 解析 M3U/M3U8 文本：#EXTINF 的频道名、tvg-logo、group-title，以及其后的流地址（支持 #EXTGRP）
  function parseM3UText(text) {
    const src = String(text || '').replace(/^\uFEFF/, '');
    const out = [];
    let meta = null;
    const epgUrls = [];
    const lines = src.split(/\r?\n/);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      if (line.startsWith('#')) {
        if (/^#EXTM3U/i.test(line)) {
          // 头部节目单地址：x-tvg-url / url-tvg / tvg-url，多个地址用逗号或竖线分隔，按顺序作为回退源
          const hre = /(?:x-tvg-url|url-tvg|tvg-url)\s*=\s*"([^"]*)"/gi;
          let hm;
          while ((hm = hre.exec(line))) {
            for (const u of hm[1].split(/[,|]/)) {
              const t = u.trim();
              if (/^https?:\/\//i.test(t) && !epgUrls.includes(t)) epgUrls.push(t);
            }
          }
        } else if (/^#EXTINF:/i.test(line)) {
          const body = line.slice(line.indexOf(':') + 1);
          const comma = body.lastIndexOf(',');
          const attrsPart = comma >= 0 ? body.slice(0, comma) : body;
          const title = comma >= 0 ? body.slice(comma + 1).trim() : '';
          const attr = {};
          const re = /([A-Za-z0-9_-]+)\s*=\s*"([^"]*)"/g;
          let m;
          while ((m = re.exec(attrsPart))) attr[m[1].toLowerCase()] = m[2];
          meta = {
            name: title || attr['tvg-name'] || '',
            logo: (attr['tvg-logo'] || '').trim(),
            group: (attr['group-title'] || '').trim(),
            tvgId: (attr['tvg-id'] || '').trim(),
            catchup: (attr['catchup'] || '').trim(),
            catchupDays: parseInt(attr['catchup-days'] || '0', 10) || 0,
            catchupSource: (attr['catchup-source'] || '').trim(),
            tvgRec: (attr['tvg-rec'] !== undefined ? attr['tvg-rec'] : (attr['timeshift'] || '')).trim()
          };
        } else if (/^#EXTGRP:/i.test(line) && meta) {
          meta.group = line.slice(line.indexOf(':') + 1).trim();
        }
        continue;
      }
      const url = line;
      if (!/^(https?|rtmp|rtsp|rtp|udp|mms|mmsh|file):/i.test(url)) { meta = null; continue; }
      const info = meta || { name: '', logo: '', group: '', tvgId: '', catchup: '', catchupDays: 0, catchupSource: '' };
      let name = (info.name || '').trim();
      if (!name) {
        try { name = decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() || ''); } catch (_) { name = ''; }
        if (!name) name = '频道 ' + (out.length + 1);
      }
      out.push({
        name,
        logo: info.logo || '',
        group: (info.group || '').trim() || '默认分组',
        url,
        tvgId: info.tvgId || '',
        catchup: info.catchup || '',
        catchupDays: info.catchupDays || 0,
        catchupSource: info.catchupSource || '',
        tvgRec: info.tvgRec || ''
      });
      meta = null;
    }
    out.epgUrls = epgUrls;
    return out;
  }

  // ── M3U 的 XMLTV 节目单：解析 + 按 x-tvg-url 顺序回退匹配 ──
  function normEpgName(s) { return String(s || '').trim().toLowerCase().replace(/[\s\-_·・.]/g, ''); }
  function pad2(n) { return String(n).padStart(2, '0'); }
  function fmtLocalIso(ms) {
    const d = new Date(ms);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }
  // XMLTV 时间："20261222180000 +0800"（UTC 偏移）；解析为时间戳，再按本地时间格式化为 start_time / end_time
  function parseXmltvTime(v) {
    const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?\s*([+-]\d{2}:?\d{2})?/.exec(String(v || '').trim());
    if (!m) return NaN;
    const y = +m[1], mo = +m[2] - 1, d = +m[3], h = +m[4], mi = +m[5], se = m[6] ? +m[6] : 0;
    if (m[7]) {
      const sign = m[7][0] === '-' ? -1 : 1;
      const digits = m[7].slice(1).replace(':', '');
      const offMin = sign * (parseInt(digits.slice(0, 2), 10) * 60 + parseInt(digits.slice(2, 4), 10));
      return Date.UTC(y, mo, d, h, mi, se) - offMin * 60000;
    }
    return new Date(y, mo, d, h, mi, se).getTime();
  }
  // 解析 XMLTV 文本，返回 { byId: Map<channelId, programs[]>, byName: Map<频道名, programs[]> }
  function parseXmltv(text) {
    let doc;
    try { doc = new DOMParser().parseFromString(String(text || ''), 'text/xml'); } catch (_) { return null; }
    if (!doc || !doc.documentElement) return null;
    if (doc.getElementsByTagName('parsererror').length) return null;
    const progsByCid = new Map();
    const progNodes = doc.getElementsByTagName('programme');
    for (let i = 0; i < progNodes.length; i++) {
      const pr = progNodes[i];
      const cid = (pr.getAttribute('channel') || '').trim().toLowerCase();
      if (!cid) continue;
      const sMs = parseXmltvTime(pr.getAttribute('start'));
      const eMs = parseXmltvTime(pr.getAttribute('stop'));
      if (!isFinite(sMs) || !isFinite(eMs) || eMs <= sMs) continue;
      let title = '';
      const tNodes = pr.getElementsByTagName('title');
      for (let j = 0; j < tNodes.length; j++) { const t = (tNodes[j].textContent || '').trim(); if (t) { title = t; break; } }
      if (!title) title = '(无标题)';
      const dNode = pr.getElementsByTagName('desc')[0];
      const desc = dNode ? (dNode.textContent || '').trim() : '';
      let arr = progsByCid.get(cid);
      if (!arr) { arr = []; progsByCid.set(cid, arr); }
      arr.push({ start_time: fmtLocalIso(sMs), end_time: fmtLocalIso(eMs), title, description: desc });
    }
    const byId = new Map();
    for (const [cid, arr] of progsByCid) {
      arr.sort((a, b) => (parseLocalTime(a.start_time) - parseLocalTime(b.start_time)));
      byId.set(cid, arr);
    }
    const byName = new Map();
    const chNodes = doc.getElementsByTagName('channel');
    for (let i = 0; i < chNodes.length; i++) {
      const cn = chNodes[i];
      const id = (cn.getAttribute('id') || '').trim().toLowerCase();
      if (!id) continue;
      const programs = byId.get(id);
      if (!programs || !programs.length) continue;
      const dns = cn.getElementsByTagName('display-name');
      for (let j = 0; j < dns.length; j++) {
        const k = normEpgName(dns[j].textContent);
        if (k && !byName.has(k)) byName.set(k, programs);
      }
      const kid = normEpgName(id);
      if (kid && !byName.has(kid)) byName.set(kid, programs);
    }
    return { byId, byName };
  }

  async function ensureM3uEpg() {
    if (S.m3uEpg && Date.now() - S.m3uEpg.ts < 30 * 60 * 1000) return S.m3uEpg;
    if (S.m3uEpgPromise) return S.m3uEpgPromise;
    const urls = (S.m3uEpgUrls || []).slice();
    const epoch = S.m3uEpgEpoch = (S.m3uEpgEpoch || 0) + 1;
    const p = (async () => {
      const sources = [];
      for (const url of urls) {
        const src = { url, ok: false, byId: new Map(), byName: new Map() };
        try {
          const r = await mp.m3u.fetch(url, 45000);
          if (r && r.ok && r.text) {
            const parsed = parseXmltv(r.text);
            if (parsed) { src.ok = true; src.byId = parsed.byId; src.byName = parsed.byName; }
            else log('epg parse failed', url);
          } else log('epg fetch failed', url, r && r.error);
        } catch (e) { log('epg source error', url, e); }
        sources.push(src);
      }
      const res = { ts: Date.now(), sources };
      if (S.m3uEpgEpoch === epoch) { S.m3uEpg = res; S.m3uEpgPromise = null; }
      return res;
    })();
    S.m3uEpgPromise = p;
    return p;
  }

  // 按 x-tvg-url 的顺序逐个源查找：先按 tvg-id 精确匹配，再按频道名（忽略大小写与空格）匹配；找到即用，找不到看下一个源
  function findM3uPrograms(epg, ch) {
    if (!epg || !ch) return [];
    const id = String(ch.tvg_id || '').trim().toLowerCase();
    const nameKey = normEpgName(ch.name);
    for (const src of (epg.sources || [])) {
      if (!src || !src.ok) continue;
      if (id) {
        const p1 = src.byId.get(id);
        if (p1 && p1.length) return p1;
        const p2 = src.byName.get(normEpgName(id));
        if (p2 && p2.length) return p2;
      }
      if (nameKey) {
        const p3 = src.byName.get(nameKey);
        if (p3 && p3.length) return p3;
      }
    }
    return [];
  }

  // 把已加载的 XMLTV 节目单批量套用到 M3U 频道：频道列表的「正在播放 + 进度条」和节目单缓存
  function applyM3uEpgToChannels(epg) {
    if (!S.m3uMode || !epg) return;
    for (const ch of S.channels) {
      const programs = findM3uPrograms(epg, ch);
      if (!programs.length) continue;
      S.epgCache.set('m3u:' + ch.id, { ts: Date.now(), programs });
      const live = findLiveProgram(programs);
      if (live >= 0) {
        const p = programs[live];
        ch.current_epg = `${hhmm(p.start_time)}-${hhmm(p.end_time)} ${p.title || ''}`.trim();
        const nxt = programs[live + 1];
        ch.next_epg = nxt ? `${hhmm(nxt.start_time)} ${nxt.title || ''}`.trim() : '';
      }
    }
    const cur = currentChannel();
    if (cur) {
      const progs = cachedEpg('m3u:' + cur.id) || findM3uPrograms(epg, cur);
      if (progs && progs.length) {
        S.currentEpgPrograms = progs;
        if (!S.catchup) updateOsdEpg();
      }
      if (S.activePanel === 'epg' && S.epgChannelId === cur.id) {
        S.epgList = todayPrograms(S.currentEpgPrograms || []);
        S.epgLoading = false;
        const live = findLiveProgram(S.epgList);
        S.epgFocus = live >= 0 ? live : 0;
        renderEpg();
      }
    }
    if (S.activePanel === 'zapping') renderZapping();
    if (S.osdVisible) updateOsdProgress();
  }

  // 生成 M3U 回看候选地址（按优先级排列，播放失败依次尝试下一个）：
  //   1) 有 catchup-source 模板：按占位符展开；有 catchup 类型：按类型生成
  //   2) 没写任何属性：自动探测常见格式——华为/ZTE 平台(/PLTV/、/TVOD/) 用 playseek=YYYYMMDDHHMMSS-YYYYMMDDHHMMSS，
  //      以及 Xtream timeshift、Flussonic archive、shift(utc/lutc) 等
  function m3uYmdHms(ts) {
    const d = new Date(ts * 1000);
    const p2 = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
  }
  function buildM3uCatchupUrls(ch, line, cu) {
    const raw = String((line && line.stream_url) || (ch && ch.stream_url) || '').trim();
    if (!raw || !cu) return [];
    const start = cu.startUnix, end = cu.endUnix;
    const now = Math.floor(Date.now() / 1000);
    const dur = Math.max(1, end - start);
    const durMin = Math.max(1, Math.round(dur / 60));
    const fmt = (ts, utc) => {
      const d = new Date(ts * 1000);
      const p2 = (n) => String(n).padStart(2, '0');
      const Y = utc ? d.getUTCFullYear() : d.getFullYear();
      const M = (utc ? d.getUTCMonth() : d.getMonth()) + 1;
      const D = utc ? d.getUTCDate() : d.getDate();
      const h = utc ? d.getUTCHours() : d.getHours();
      const mi = utc ? d.getUTCMinutes() : d.getMinutes();
      const sec = utc ? d.getUTCSeconds() : d.getSeconds();
      return `${Y}${p2(M)}${p2(D)}${p2(h)}${p2(mi)}${p2(sec)}`;
    };
    const vars = {
      start: String(start), end: String(end), utc: String(start), utcend: String(end),
      lutc: String(now), now: String(now), timestamp: String(now), 'timestamp-start': String(start),
      duration: String(dur), duration_min: String(durMin), offset: String(Math.max(0, now - start)),
      starttime: fmt(start, false), endtime: fmt(end, false),
      startutc: fmt(start, true), endutc: fmt(end, true),
      local: fmt(start, false), localstart: fmt(start, false), localend: fmt(end, false), localnow: fmt(now, false),
      Y: fmt(start, true).slice(0, 4), m: fmt(start, true).slice(4, 6), d: fmt(start, true).slice(6, 8),
      H: fmt(start, true).slice(8, 10), M: fmt(start, true).slice(10, 12), S: fmt(start, true).slice(12, 14)
    };
    const tpl = String((line && line.catchup_source) || (ch && ch.catchup_source) || '').trim();
    const type = String((line && line.catchup) || (ch && ch.catchup) || '').trim().toLowerCase();
    const out = [];
    const push = (u) => { if (u && !out.includes(u)) out.push(u); };
    const joinQuery = (base, suffix) => {
      if (!suffix) return base;
      if (suffix.startsWith('?') && base.includes('?')) return base + '&' + suffix.slice(1);
      if (suffix.startsWith('&') && !base.includes('?')) return base + '?' + suffix.slice(1);
      return base + suffix;
    };
    const shiftUrl = () => joinQuery(raw, `?utc=${start}&lutc=${now}`);
    const playseekUrl = () => joinQuery(raw, `?playseek=${m3uYmdHms(start)}-${m3uYmdHms(end)}`);
    const xtreamUrl = () => {
      const m = /^(https?:\/\/[^/]+)\/(?:live\/)?([^/]+)\/([^/]+)\/(\d+)(?:\.\w+)?(?:\?.*)?$/.exec(raw);
      if (!m) return '';
      const d = new Date(start * 1000);
      const p2 = (n) => String(n).padStart(2, '0');
      const stamp = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}:${p2(d.getHours())}-${p2(d.getMinutes())}`;
      return `${m[1]}/timeshift/${m[2]}/${m[3]}/${Math.max(1, Math.ceil(dur / 60))}/${stamp}/${m[4]}.ts`;
    };
    const flussonicUrls = () => {
      const qi = raw.indexOf('?');
      const query = qi >= 0 ? raw.slice(qi) : '';
      const path = (qi >= 0 ? raw.slice(0, qi) : raw).replace(/\/+$/, '');
      const idx = path.lastIndexOf('/');
      const dir = path.slice(0, idx);
      const file = path.slice(idx + 1);
      const span = `${start}-${dur}`;
      const ago = Math.max(0, now - start);
      const fmtList = (base2, name) => [`${base2}/archive-${span}.m3u8`, `${base2}/index-${span}.m3u8`, `${base2}/timeshift_abs-${start}.m3u8`, `${base2}/timeshift_rel-${ago}.m3u8`].map(x => x + query);
      if (file === 'index.m3u8' || file === 'video.m3u8') return fmtList(dir);
      if (file === 'mpegts' || /\.ts$/i.test(file)) return [`${dir}/timeshift_abs-${start}.ts`, `${dir}/archive-${span}.ts`, `${dir}/archive-${span}.m3u8`].map(x => x + query);
      if (file.endsWith('.m3u8')) { const tr = file.slice(0, -5); return [`${dir}/${tr}-${span}.m3u8`, `${dir}/archive-${span}.m3u8`, `${dir}/${tr}-timeshift_rel-${ago}.m3u8`].map(x => x + query); }
      return [];
    };

    // 显式属性优先
    if (tpl) {
      const fill = (m, k) => { const v = vars[String(k).toLowerCase()]; return v !== undefined ? v : m; };
      const filled = tpl.replace(/\$\{\(([ben])\)([^}]*)\}/gi, (m, which, pat) => {
        const ts = which.toLowerCase() === 'b' ? start : (which.toLowerCase() === 'e' ? end : now);
        try {
          const d = new Date(ts * 1000);
          return pat.replace(/yyyy/gi, String(d.getFullYear())).replace(/MM/g, String(d.getMonth() + 1).padStart(2, '0'))
            .replace(/dd/gi, String(d.getDate()).padStart(2, '0')).replace(/HH/g, String(d.getHours()).padStart(2, '0'))
            .replace(/mm/g, String(d.getMinutes()).padStart(2, '0')).replace(/ss/gi, String(d.getSeconds()).padStart(2, '0'));
        } catch (_) { return m; }
      }).replace(/\$\{(\w+)\}/gi, fill).replace(/\{(\w+)\}/gi, fill);
      if (/^https?:\/\//i.test(filled)) push(filled);
      else if (/^[?&]/.test(filled)) push(joinQuery(raw, filled));
      else if (/^[a-z][a-z0-9+.-]*:/i.test(filled)) push(filled);
      else { try { push(new URL(filled, raw).toString()); } catch (_) { push(raw + filled); } }
    }
    if (type) {
      if (type === 'flussonic' || type === 'fs' || type === 'flussonic-hls' || type === 'flussonic-ts') flussonicUrls().forEach(push);
      else if (type === 'xc') push(xtreamUrl());
      else shiftUrl() && push(shiftUrl());
    }
    // 没写属性（或显式格式生成失败）：自动探测
    if (!out.length) {
      const pathOnly = raw.split('?')[0];
      const huawei = /\/(?:PLTV|TVOD)\//i.test(pathOnly);
      const file = pathOnly.replace(/\/+$/, '').split('/').pop();
      const flussonicLike = file === 'mpegts' || ['index.m3u8', 'mono.m3u8', 'video.m3u8'].includes(file);
      const usual = [];
      usual.push(xtreamUrl());
      if (flussonicLike) usual.push(...flussonicUrls());
      usual.push(shiftUrl());
      if (huawei) { push(playseekUrl()); usual.forEach(push); }
      else { usual.forEach(push); push(playseekUrl()); }
    }
    return out.filter(Boolean);
  }

  function guessStreamType(url) {
    const p = String(url || '').split('?')[0].toLowerCase();
    if (/\.m3u8?$/.test(p)) return 'hls';
    if (/\.flv$/.test(p)) return 'flv';
    if (/\.ts$/.test(p)) return 'ts';
    if (/\.mp4$/.test(p) || /\.mkv$/.test(p)) return '';
    return '';
  }

  async function startM3U(source) {
    stopPlaybackAndTimers();
    S.m3uMode = true; S.m3uSource = source || ''; S.m3uLoading = false;
    S.mainStarted = true; S.authVisible = false;
    S.groups = []; S.groupChannels.clear(); S.channels = []; S.filtered = [];
    S.currentIndex = -1; S.currentChannelId = -1; S.currentLineIndex = 0; S.currentMem = null;
    S.currentEpgPrograms = []; S.epgList = []; S.epgChannelId = -1; S.epgCache.clear();
    S.m3uEpgUrls = []; S.m3uEpg = null; S.m3uEpgPromise = null; S.m3uEpgEpoch = (S.m3uEpgEpoch || 0) + 1;
    S.catchup = null; S.coreRetryLevel = 0; S.skipCount = 0; S.userSwitched = false;
    S.announcement = '';
    clearTimeout(S.marqueeTimer); clearTimeout(S.marqueeHideTimer);
    el.announcementBar.classList.add('hidden'); S.marqueeRunning = false;
    S.splashShown = true; // M3U 模式不播服务器开机画面
    el.splash.classList.add('hidden');
    closeAllPanels();
    hideAuthScreen();
    el.videoPlaceholder.classList.add('show');
    showBuffering('正在加载 M3U 播放列表...');
    await loadM3U(source);
  }

  async function loadM3U(source) {
    S.m3uLoading = true;
    let r = null;
    try { r = await mp.m3u.load(source); } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
    S.m3uLoading = false;
    if (!S.m3uMode || S.m3uSource !== source) return false;
    if (!r || !r.ok) {
      const msg = (r && r.error) || '无法读取 M3U 播放列表';
      hideBuffering();
      el.videoPlaceholder.classList.add('show');
      S.osdInfoText = '';
      toast(`M3U 加载失败：${msg}`, 4200);
      log('m3u load failed', msg);
      return false;
    }
    const entries = parseM3UText(r.text || '');
    if (!entries.length) {
      hideBuffering();
      el.videoPlaceholder.classList.add('show');
      toast('M3U 播放列表中没有可用频道', 3600);
      log('m3u empty', source);
      return false;
    }
    const groupOrder = [];
    const groupIdByTitle = new Map();
    for (const e of entries) {
      if (!groupIdByTitle.has(e.group)) {
        const gid = groupOrder.length + 1;
        groupIdByTitle.set(e.group, gid);
        groupOrder.push({ id: gid, name: e.group });
      }
    }
    S.groups = [{ id: 0, name: '全部' }, ...groupOrder];
    S.m3uEpgUrls = Array.isArray(entries.epgUrls) ? entries.epgUrls.slice() : [];
    S.m3uEpg = null; S.m3uEpgPromise = null; S.m3uEpgEpoch = (S.m3uEpgEpoch || 0) + 1;
    const list = entries.map((e, i) => {
      const st = guessStreamType(e.url);
      const ctype = (e.catchup || '').trim();
      const csrc = (e.catchupSource || '').trim();
      // 没有 catchup 属性的频道也默认支持回看（自动探测 playseek / utc / 常见时移格式），tvg-rec="0" 明确关闭
      const canCatch = String(e.tvgRec || '').trim() !== '0';
      return {
        id: i + 1,
        name: e.name,
        group_id: groupIdByTitle.get(e.group) || 1,
        globalIndex: i,
        logo: e.logo || '',
        tvg_id: e.tvgId || '',
        stream_url: e.url,
        stream_type: st,
        support_catchup: canCatch,
        catchup: ctype, catchup_source: csrc, catchup_days: e.catchupDays || 0,
        lines: [{ stream_url: e.url, stream_type: st, content_type: '', user_agent: '', custom_headers: '',
          support_catchup: canCatch, catchup: ctype, catchup_source: csrc, catchup_days: e.catchupDays || 0 }]
      };
    });
    S.groupChannels.clear();
    for (const g of groupOrder) S.groupChannels.set(g.id, list.filter(c => c.group_id === g.id));
    rebuildChannels();
    const priority = groupOrder.find(g => g.id === S.lastGroupId) || groupOrder[0];
    S.currentGroupId = priority.id;
    refilter();
    let target = S.pendingLastChannelId >= 0 ? S.channels.findIndex(c => c.id === S.pendingLastChannelId) : -1;
    if (target < 0) target = 0;
    S.pendingLastChannelId = -1;
    hideBuffering();
    toast(`已加载 M3U：${entries.length} 个频道 / ${groupOrder.length} 个分组`, 2400);
    // 后台预加载节目单，用于频道列表的「正在播放」和节目单面板
    if (S.m3uEpgUrls.length) {
      ensureM3uEpg().then((epg) => {
        if (!S.m3uMode || S.m3uSource !== source) return;
        applyM3uEpgToChannels(epg);
      }).catch((e) => log('m3u epg preload failed', e));
    }
    await playChannel(target);
    return true;
  }

  function stopPlaybackAndTimers() {
    S.playGen++;
    clearTimeout(S.connectTimer); clearTimeout(S.autoSkipTimer);
    stopSeek();
    reportHistory();
    engine.stop();
    clearTimeout(S.marqueeTimer); clearTimeout(S.marqueeHideTimer);
    clearTimeout(S.channelInputTimer); el.channelInput.classList.add('hidden');
    S.catchup = null; S.isVod = false;
  }

  function showSplashIfNeeded(data) {
    if (!data.startupMediaEnabled || !data.startupMedia || S.splashShown) return Promise.resolve();
    S.splashShown = true;
    const url = absUrl(data.startupMedia);
    const type = String(data.startupMediaType || 'image').toLowerCase();
    const duration = Math.max(1, Number(data.startupDuration) || 5);
    const skipAfter = Math.max(0, Number(data.startupSkipAfter) || 0);
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return; done = true;
        clearTimeout(timer); clearTimeout(skipTimer); clearInterval(tick);
        try { el.splashVideo.pause(); el.splashVideo.removeAttribute('src'); el.splashVideo.load(); } catch (_) { /* ignore */ }
        el.splash.classList.add('hidden');
        el.splashImg.classList.add('hidden'); el.splashVideo.classList.add('hidden'); el.splashSkip.classList.add('hidden');
        resolve();
      };
      el.splash.classList.remove('hidden');
      el.splashSkip.classList.add('hidden');
      const isVideo = type === 'video' || (type === 'auto' && /\.(mp4|webm|mov|m4v)(\?|$)/i.test(url));
      if (isVideo) {
        el.splashVideo.classList.remove('hidden'); el.splashImg.classList.add('hidden');
        el.splashVideo.src = url; el.splashVideo.play().catch(() => {});
      } else {
        el.splashImg.classList.remove('hidden'); el.splashVideo.classList.add('hidden');
        el.splashImg.src = url;
      }
      el.splashSkip.onclick = finish;
      const timer = setTimeout(finish, duration * 1000);
      let skipTimer = null, tick = null;
      if (skipAfter > 0 && skipAfter < duration) {
        skipTimer = setTimeout(() => { el.splashSkip.classList.remove('hidden'); }, skipAfter * 1000);
      }
    });
  }

  async function loadData() {
    let groupsResp;
    try {
      groupsResp = await api('groups');
    } catch (e) {
      log('load groups failed', e);
      toast('频道分组加载失败，3 秒后重试...', 2500);
      setTimeout(() => { if (S.mainStarted && !S.authVisible) loadData(); }, 3000);
      return;
    }
    const realGroups = (groupsResp.data || []).map(g => ({ ...g }));
    S.groups = [{ id: 0, name: '全部' }, ...realGroups];

    if (!realGroups.length) {
      renderZappingIfOpen();
      el.videoPlaceholder.classList.add('show');
      showBuffering('暂无可用频道');
      return;
    }

    let priority = realGroups.find(g => g.id === S.lastGroupId) || realGroups[0];
    let firstList = [];
    try { firstList = await fetchGroupChannels(priority.id); } catch (e) { log('fetch first group failed', e); }

    // 如果上次观看的频道在其他分组，优先加载那个分组
    if (S.pendingLastChannelId >= 0 && !firstList.some(c => c.id === S.pendingLastChannelId)) {
      const others = realGroups.filter(g => g.id !== priority.id);
      const results = await Promise.allSettled(others.map(async (g) => ({ id: g.id, list: await fetchGroupChannels(g.id) })));
      for (const r of results) {
        if (r.status === 'fulfilled') S.groupChannels.set(r.value.id, r.value.list);
      }
      if (results.some(r => r.status === 'fulfilled' && r.value.list.some(c => c.id === S.pendingLastChannelId))) {
        S.groupChannels.set(priority.id, firstList);
        rebuildChannels();
        const idx = S.channels.findIndex(c => c.id === S.pendingLastChannelId);
        if (idx >= 0) { S.currentGroupId = S.channels[idx].group_id || 0; refilter(); await playChannel(idx); return; }
      }
    }

    S.groupChannels.set(priority.id, firstList);
    rebuildChannels();
    S.currentGroupId = priority.id;
    refilter();

    if (S.channels.length) {
      let target = S.pendingLastChannelId >= 0 ? S.channels.findIndex(c => c.id === S.pendingLastChannelId) : -1;
      if (target < 0) target = 0;
      await playChannel(target);
    } else {
      el.videoPlaceholder.classList.add('show');
      showBuffering('暂无可用频道');
    }

    // 后台加载其余分组
    const rest = realGroups.filter(g => g.id !== priority.id && !S.groupChannels.has(g.id));
    if (!rest.length) return;
    const results = await Promise.allSettled(rest.map(async (g) => ({ id: g.id, list: await fetchGroupChannels(g.id) })));
    let any = false;
    for (const r of results) {
      if (r.status === 'fulfilled') { S.groupChannels.set(r.value.id, r.value.list); any = true; }
    }
    if (!any || !S.mainStarted) return;
    rebuildChannels();
    if (!S.userSwitched && S.pendingLastChannelId >= 0 && S.currentChannelId !== S.pendingLastChannelId) {
      const idx = S.channels.findIndex(c => c.id === S.pendingLastChannelId);
      if (idx >= 0) {
        S.currentGroupId = S.channels[idx].group_id || 0; refilter();
        playChannel(idx);
        return;
      }
    }
    S.pendingLastChannelId = -1;
    renderZappingIfOpen();
  }

  async function fetchGroupChannels(groupId) {
    const all = []; let page = 1; const size = 500;
    for (;;) {
      const json = await api(`channels?group_id=${groupId}&page=${page}&page_size=${size}`);
      if (json.code !== 0) break;
      const d = json.data || {};
      const items = d.items || [];
      for (const it of items) all.push({ ...it, lines: Array.isArray(it.lines) ? it.lines : [], globalIndex: 0 });
      const total = d.total || 0;
      if (!items.length || all.length >= total || page >= 30) break;
      page++;
    }
    return all;
  }

  function rebuildChannels() {
    const arr = [];
    for (const g of S.groups) {
      if (g.id === 0) continue;
      const list = S.groupChannels.get(g.id);
      if (list && list.length) for (const c of list) arr.push(c);
    }
    arr.forEach((c, i) => { c.globalIndex = i; });
    S.channels = arr;
    const curId = S.currentChannelId;
    if (curId >= 0) {
      const ni = S.channels.findIndex(c => c.id === curId);
      if (ni >= 0) S.currentIndex = ni;
    }
    refilter();
  }

  function refilter() {
    S.filtered = S.currentGroupId === 0 ? S.channels.slice() : S.channels.filter(c => (c.group_id || 0) === S.currentGroupId);
  }

  // ───────────────────────────── 播放控制 ─────────────────────────────
  async function playChannel(idx, { autoSkip = false } = {}) {
    if (S.authVisible) return;
    if (idx < 0 || idx >= S.channels.length) return;
    const ch = S.channels[idx];
    if (!autoSkip) S.skipCount = 0;
    if (!autoSkip) { S.userSwitched = true; S.pendingLastChannelId = -1; }
    closeAllPanels();
    reportHistory();
    clearTimeout(S.autoSkipTimer);
    clearTimeout(S.connectTimer);
    S.playGen++;
    S.catchup = null;
    S.coreRetryLevel = 0;
    S.isVod = false;
    S.currentChannelId = ch.id;
    S.currentIndex = idx;
    S.currentEpgPrograms = [];
    S.epgList = []; S.epgChannelId = ch.id;

    const lines = getLines(ch);
    let mem = null;
    try { mem = await mp.memory.get(ch.id); } catch (_) { /* ignore */ }
    if (S.currentIndex !== idx || S.currentChannelId !== ch.id) return;
    S.currentMem = mem || {};
    S.currentLineIndex = (mem && typeof mem.lineIndex === 'number' && mem.lineIndex >= 0 && mem.lineIndex < lines.length) ? mem.lineIndex : 0;

    try { await mp.setLast(ch.id, ch.group_id || 0); } catch (_) { /* ignore */ }

    updateOsdBase();
    showOsd();
    maybeTriggerMarquee();
    await playCurrentLine();
  }

  function effectiveDecoder(ch) {
    const mem = S.currentMem || {};
    const independent = mem.decoderMode != null && mem.playerCore != null;
    return independent ? mem.decoderMode : (S.prefs.decoder_mode || 0);
  }
  function effectiveCore(ch) {
    const mem = S.currentMem || {};
    const independent = mem.decoderMode != null && mem.playerCore != null;
    let core = independent ? mem.playerCore : (S.prefs.player_core || 0);
    // 自动模式下，内核重试等级：1 -> 切换 GPU 渲染；2 -> 软件解码（见 playCurrentLine）
    if (core === 0 && S.coreRetryLevel > 0) core = 2;
    return core;
  }

  function buildResolvedStream(ch, line) {
    let url; let isDirect = false; let streamType = String(line.stream_type || '').toLowerCase();
    if (S.catchup) {
      if (S.m3uMode) {
        if (!Array.isArray(S.catchup.candidates) || !S.catchup.candidates.length) {
          S.catchup.candidates = buildM3uCatchupUrls(ch, line, S.catchup);
          S.catchup.tryIndex = 0;
        }
        const cands = S.catchup.candidates;
        const ci = Math.min(S.catchup.tryIndex || 0, Math.max(0, cands.length - 1));
        const cu = cands[ci] || '';
        const st2 = cu ? (guessStreamType(cu) || (/\.m3u8/i.test(cu) ? 'hls' : '')) : '';
        return { url: cu || String(line.stream_url || ''), isDirect: true, streamType: st2, isVod: false };
      }
      return { url: `${S.serverUrl.replace(/\/+$/, '')}/api/v1/stream/catchup/${ch.id}?start=${S.catchup.startUnix}&end=${S.catchup.endUnix}`, isDirect: false, streamType: 'hls', isVod: false };
    }
    const raw = String(line.stream_url || '').trim();
    if (/^https?:\/\//i.test(raw)) { url = raw; isDirect = true; }
    else if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^https?:/i.test(raw)) { url = raw; isDirect = true; }
    else { url = absUrl(raw); }
    const ct = String(line.content_type || '').toLowerCase();
    const path = raw.split('?')[0].toLowerCase();
    const isVod = ct === 'vod' || (isDirect && /\.(mp4|webm|mov|mkv|m4v)$/i.test(path) && !['hls', 'm3u8', 'ts', 'flv'].includes(streamType));
    return { url, isDirect, streamType, isVod };
  }

  async function playCurrentLine() {
    const ch = currentChannel();
    if (!ch || S.authVisible) return;
    const lines = getLines(ch);
    const gen = ++S.playGen;
    clearTimeout(S.connectTimer);
    clearTimeout(S.autoSkipTimer);

    if (!lines.length) { S.osdInfoText = '该频道暂无可用线路'; showOsd(); handlePlaybackError(); return; }
    if (S.currentLineIndex >= lines.length) S.currentLineIndex = 0;
    const line = lines[S.currentLineIndex];
    const resolved = buildResolvedStream(ch, line);

    const connText = lines.length > 1 ? `连接中... (线路 ${S.currentLineIndex + 1}/${lines.length})` : '连接中...';
    if (!S.catchup) S.osdInfoText = connText;
    else S.osdInfoText = `回看: ${S.catchup.title}`;
    updateOsdBase();
    if (gen !== S.playGen) return;

    S.stopped = false;
    S.isVod = !!resolved.isVod;
    S.paused = false;
    S.vodSeeking = false;
    stopSeek();
    // 从回看/点播（尤其暂停或拖动进度后）切回直播时，先确保 mpv 解除暂停，避免新流加载后停在暂停态
    try { engine.pause(false); } catch (_) { /* ignore */ }
    S.vodDur = 0; S.vodCur = 0;
    applyVodMode();
    el.videoPlaceholder.classList.remove('show');
    showBuffering(connText);
    loadEpgForChannel(ch, true);

    let hwdecMode = Number(effectiveDecoder(ch)) || 0;
    const voPref = effectiveCore(ch);
    // 自动模式重试第 2 级：改用软件解码
    if ((S.prefs.player_core || 0) === 0 && S.coreRetryLevel >= 2) hwdecMode = 2;
    const kind = engine.play(resolved.url, {
      streamType: resolved.streamType,
      userAgent: line.user_agent || '',
      customHeaders: line.custom_headers || '',
      voPref,
      hwdecMode,
      passthrough: !!S.prefs.audio_passthrough,
      cacheMs: Number(S.prefs.network_cache_ms) || 0,
      isDirect: !!resolved.isDirect
    });
    log('play', ch.name, `line ${S.currentLineIndex + 1}/${lines.length}`, kind, `vo=${voPref} hwdec=${hwdecMode}`, resolved.url);

    clearTimeout(S.connectTimer);
    S.connectTimer = setTimeout(() => {
      if (gen !== S.playGen) return;
      if (!engine.started) onEngineError(kind, '连接超时');
    }, 30000);
  }

  function onEnginePlaying(info) {
    clearTimeout(S.connectTimer);
    hideBuffering();
    el.videoPlaceholder.classList.remove('show');
    if (!S.catchup) { S.osdInfoText = info || engine.describe(); S.skipCount = 0; }
    updateOsdInfo();
    updateOsdBase();
    if (S.osdVisible) { updateOsdEpg(); updateOsdProgress(); applyVodMode(); }
    if (!S.playStartTs) S.playStartTs = Date.now();
    updateTrackButtons();
  }

  function onEngineError(kind, detail) {
    clearTimeout(S.connectTimer);
    hideBuffering();
    log('engine error', kind, detail);
    S.osdInfoText = '播放失败';
    updateOsdInfo();
    handlePlaybackError(kind, detail);
  }

  function handlePlaybackError(kind, detail) {
    const ch = currentChannel();
    if (!ch || S.authVisible) return;
    const lines = getLines(ch);
    S.playGen++; // 使当前播放回调失效

    // M3U 回看：当前候选地址失败，依次尝试下一个时移格式
    if (S.catchup && S.m3uMode && Array.isArray(S.catchup.candidates) && (S.catchup.tryIndex || 0) + 1 < S.catchup.candidates.length) {
      S.catchup.tryIndex = (S.catchup.tryIndex || 0) + 1;
      log('catchup retry', S.catchup.tryIndex + 1, '/', S.catchup.candidates.length, S.catchup.candidates[S.catchup.tryIndex]);
      playCurrentLine();
      return;
    }
    // 回看失败：把服务端给出的原因显示出来，然后返回直播
    if (S.catchup) {
      const why = String(detail || '').trim();
      const shortWhy = why && why !== '播放失败' ? (why.length > 48 ? why.slice(0, 48) + '…' : why) : '';
      toast(shortWhy ? `回看失败：${shortWhy}，返回直播` : '回看播放失败，返回直播', 4200);
      S.catchup = null; S.osdInfoText = '';
      loadEpgForChannel(ch, true);
      playCurrentLine();
      return;
    }

    const globalCore = S.prefs.player_core || 0;
    // 手动指定内核：只换线路，不换内核
    if (globalCore !== 0) {
      if (lines.length > 1 && S.currentLineIndex < lines.length - 1) {
        S.currentLineIndex++;
        mp.memory.updateLine(ch.id, S.currentLineIndex);
        toast(`当前线路无法播放，切换线路 ${S.currentLineIndex + 1}...`);
        playCurrentLine();
        return;
      }
      S.currentLineIndex = 0;
      S.osdInfoText = '所有线路均无法播放，请切换为智能模式或更换其他频道';
      showOsd();
      return;
    }

    // 智能模式 1：优先切换线路
    if (lines.length > 1 && S.currentLineIndex < lines.length - 1) {
      S.currentLineIndex++;
      S.coreRetryLevel = 0;
      mp.memory.updateLine(ch.id, S.currentLineIndex);
      toast(`当前线路失效，切换线路 ${S.currentLineIndex + 1}...`);
      playCurrentLine();
      return;
    }
    // 智能模式 2：所有线路失败后切换内核重试
    if (S.coreRetryLevel < 2) {
      S.currentLineIndex = 0;
      S.coreRetryLevel++;
      const coreName = S.coreRetryLevel === 1 ? 'GPU 渲染' : '软件解码';
      toast(`所有线路失败，尝试使用 ${coreName} 重试...`);
      playCurrentLine();
      return;
    }
    // 全部失败：自动跳过
    S.coreRetryLevel = 0;
    S.currentLineIndex = 0;
    toast('所有线路和内核均已失效', 3000);
    S.skipCount++;
    if (S.skipCount >= MAX_AUTO_SKIPS) {
      S.skipCount = 0;
      S.osdInfoText = '多个频道连续播放失败，已停止自动换台';
      toast(S.osdInfoText, 3000);
      showOsd();
      return;
    }
    toast('当前频道失效，自动为您跳过');
    if (S.channels.length) {
      const gen = S.playGen;
      S.autoSkipTimer = setTimeout(() => {
        if (gen !== S.playGen || S.authVisible) return;
        playChannel((S.currentIndex + 1) % S.channels.length, { autoSkip: true });
      }, 1000);
    }
  }

  function onEngineEnded() {
    const ch = currentChannel();
    if (!ch) return;
    if (S.catchup) {
      toast('回看播放完毕');
      S.catchup = null; S.osdInfoText = '回看播放完毕';
      showOsd();
      loadEpgForChannel(ch, true);
      return;
    }
    if (S.isVod) {
      S.osdInfoText = '播放完毕';
      showOsd();
      updateVodInfo();
      return;
    }
    // 直播流断流：1 秒后静默重连当前线路
    S.osdInfoText = '连接中...';
    updateOsdInfo();
    showBuffering('连接中...');
    const gen = S.playGen;
    setTimeout(() => { if (gen === S.playGen && !S.authVisible && S.mainStarted) playCurrentLine(); }, 1000);
  }

  function onMeta(meta) {
    if (isSeekable() && meta.duration && !S.vodDur) S.vodDur = meta.duration;
    updateVodInfo();
  }

  function onTimeUpdate(cur, dur) {
    S.vodCur = cur;
    if (dur) S.vodDur = dur;
    if (isSeekable() && !S.vodSeeking && S.vodDur > 0) {
      const p = clamp(Math.round((cur / S.vodDur) * 1000), 0, 1000);
      if (S.osdVisible) {
        el.vodSeek.value = String(p);
        el.vodCur.textContent = formatHMS(cur);
        el.vodTotal.textContent = formatHMS(S.vodDur);
      }
    }
    if (S.osdVisible && !S.isVod) updateOsdProgress();
    if (S.osdVisible && S.isVod) updateOsdProgress();
  }

  function switchChannel(delta) {
    if (!S.channels.length) return;
    const n = S.channels.length;
    let idx = S.currentIndex;
    if (idx < 0) idx = 0;
    else idx = (idx + delta + n) % n;
    if (idx === S.currentIndex && engine.isAlive() && !S.isVod) return;
    S.currentLineIndex = 0; // 手动换台重置线路（playChannel 会从记忆读取）
    playChannel(idx);
  }

  function reportHistory() {
    if (!S.playStartTs) return;
    const dur = Math.round((Date.now() - S.playStartTs) / 1000);
    S.playStartTs = 0;
    const ch = currentChannel();
    if (!ch || dur < 1) return;
    if (S.m3uMode) return; // M3U 模式无服务器，不上报观看历史
    const lastPos = Math.round(engine.getTimePos() || 0);
    mp.api('history', { method: 'POST', body: { channel_id: ch.id, duration: dur, last_pos: lastPos, client_id: S.clientId || 0 } }).catch(() => {});
  }

  // ───────────────────────────── OSD ─────────────────────────────
  function showBuffering(text) { el.bufferingText.textContent = text || '缓冲中...'; el.buffering.classList.remove('hidden'); }
  function hideBuffering() { el.buffering.classList.add('hidden'); }
  function showPlaceholder() { el.videoPlaceholder.classList.add('show'); }

  function updateOsdBase() {
    const ch = currentChannel();
    if (!ch) return;
    const lines = getLines(ch);
    el.osdNum.textContent = pad3(ch.globalIndex + 1);
    el.osdName.textContent = ch.name || '';
    el.osdLineInfo.textContent = lines.length ? `${Math.min(S.currentLineIndex, lines.length - 1) + 1}/${lines.length}` : '';
    const logoUrl = ch.logo ? absUrl(ch.logo) : '';
    if (S.prefs.show_channel_logo && logoUrl) { el.osdLogo.src = logoUrl; el.osdLogo.classList.remove('hidden'); el.osdLogo.onerror = () => el.osdLogo.classList.add('hidden'); }
    else { el.osdLogo.classList.add('hidden'); }
    updateOsdInfo();
  }

  function updateOsdInfo() {
    el.osdInfo.textContent = S.osdInfoText || '';
  }

  function findLiveProgram(programs) {
    const now = Date.now();
    for (let i = 0; i < programs.length; i++) {
      const s = parseLocalTime(programs[i].start_time), e = parseLocalTime(programs[i].end_time);
      if (s && e && now >= s.getTime() && now < e.getTime()) return i;
    }
    return -1;
  }

  function updateOsdEpg() {
    const ch = currentChannel();
    if (!ch) return;
    let curText = '', nextText = '';
    const programs = S.currentEpgPrograms || [];
    const liveIdx = programs.length ? findLiveProgram(programs) : -1;
    if (S.catchup) {
      curText = `回看: ${S.catchup.title}`;
      nextText = '';
    } else if (liveIdx >= 0) {
      const p = programs[liveIdx];
      curText = `正在播放: ${hhmm(p.start_time)}-${hhmm(p.end_time)} ${p.title}`;
      if (programs[liveIdx + 1]) nextText = `接下来: ${hhmm(programs[liveIdx + 1].start_time)} ${programs[liveIdx + 1].title}`;
      else if (ch.next_epg) nextText = `接下来: ${ch.next_epg}`;
    } else {
      curText = ch.current_epg ? `正在播放: ${ch.current_epg}` : '';
      nextText = ch.next_epg ? `接下来: ${ch.next_epg}` : '';
    }
    el.osdEpg.textContent = curText;
    el.osdNextEpg.textContent = nextText;
  }

  function currentPercent() {
    const ch = currentChannel();
    if (!ch) return 0;
    if (S.isVod && S.vodDur > 0) return clamp((S.vodCur / S.vodDur) * 100, 0, 100);
    if (S.catchup) return S.vodDur > 0 ? clamp((S.vodCur / S.vodDur) * 100, 0, 100) : 0;
    // 优先用当前 EPG 节目实际时间
    const programs = S.currentEpgPrograms || [];
    const liveIdx = programs.length ? findLiveProgram(programs) : -1;
    if (liveIdx >= 0) {
      const s = parseLocalTime(programs[liveIdx].start_time), e = parseLocalTime(programs[liveIdx].end_time);
      if (s && e && e > s) return clamp(((Date.now() - s.getTime()) / (e.getTime() - s.getTime())) * 100, 0, 100);
    }
    return dynamicPercent(ch);
  }

  // 可拖动进度条（点播 / 回看 共用信息栏里的 vodControl：暂停键 + 当前时间 + 进度条 + 总时长）
  function isSeekable() { return !!S.isVod || !!S.catchup; }

  function updateOsdProgress() {
    el.osdProgressFill.style.width = `${currentPercent().toFixed(1)}%`;
    if (isSeekable()) updateVodInfo();
  }

  function applyVodMode() {
    const vod = isSeekable();
    el.vodControl.classList.toggle('hidden', !vod);
    el.osdProgress.classList.toggle('hidden', vod);
    if (el.btnOsdLive) el.btnOsdLive.classList.toggle('hidden', !S.catchup); // 回看时才显示「返回直播」
    if (vod) updateVodInfo();
  }

  function updateVodInfo() {
    if (!isSeekable()) { el.btnAudio.classList.add('hidden'); el.btnSubtitle.classList.add('hidden'); return; }
    el.vodCur.textContent = formatHMS(S.vodCur);
    el.vodTotal.textContent = formatHMS(S.vodDur || 0);
    if (S.vodDur > 0 && !S.vodSeeking) el.vodSeek.value = String(clamp(Math.round((S.vodCur / S.vodDur) * 1000), 0, 1000));
    el.btnVodPlay.textContent = S.paused ? '▶' : '❚❚';
    const au = engine.getAudioTracks(), sub = engine.getSubtitleTracks();
    el.btnAudio.classList.toggle('hidden', au.length === 0);
    el.btnSubtitle.classList.toggle('hidden', sub.length === 0);
  }

  function updateTrackButtons() {
    if (!isSeekable()) { el.btnAudio.classList.add('hidden'); el.btnSubtitle.classList.add('hidden'); return; }
    updateVodInfo();
  }

  function toggleVodPlay() {
    if (!isSeekable()) return;
    const target = !S.paused;
    engine.pause(target);
    S.paused = target;
    updateVodInfo();
    showOsd();
  }

  function showOsd() {
    if (S.authVisible) return;
    if (!currentChannel()) return;
    updateOsdBase(); updateOsdEpg(); applyVodMode(); updateOsdProgress();
    el.osd.classList.remove('hidden');
    // 重新触发进入动画
    el.osd.style.animation = 'none'; void el.osd.offsetWidth; el.osd.style.animation = '';
    S.osdVisible = true;
    restartOsdTimer();
    updateTimeOverlay();
    updateGlobalProgress();
  }

  function restartOsdTimer() {
    clearTimeout(S.osdTimer);
    S.osdTimer = setTimeout(() => { if (!S.vodSeeking && !S.seekHold) hideOsd(); else restartOsdTimer(); }, OSD_HIDE_MS);
  }

  function hideOsd() {
    el.osd.classList.add('hidden');
    S.osdVisible = false;
    updateTimeOverlay();
    updateGlobalProgress();
  }

  // ───────────────────────────── VOD 拖动 ─────────────────────────────
  function seekTo(sec) {
    const dur = S.vodDur || engine.getDuration() || 0;
    if (!dur) return;
    const t = clamp(sec, 0, Math.max(0, dur - 0.5));
    engine.seek(t);
    S.vodCur = t;
    updateVodInfo();
  }

  function startSeek(dir) {
    const dur = S.vodDur || engine.getDuration() || 0;
    if (!dur) return;
    if (S.seekHold) return;
    S.seekHold = { dir, start: performance.now() };
    showOsd();
    seekTo((S.vodCur || engine.getTimePos() || 0) + dir * Math.max(10, dur * 0.03));
    S.seekTimer = setInterval(() => {
      if (!S.seekHold) return;
      const p = S.vodCur || 0;
      const elapsed = (performance.now() - S.seekHold.start) / 1000;
      const speed = Math.min(60 + elapsed * 60, 300);
      seekTo(p + S.seekHold.dir * speed * 0.08);
      restartOsdTimer();
    }, 80);
  }

  function stopSeek() {
    if (S.seekTimer) { clearInterval(S.seekTimer); S.seekTimer = null; }
    if (S.seekHold) { S.seekHold = null; restartOsdTimer(); }
  }

  // ───────────────────────────── EPG ─────────────────────────────
  function cachedEpg(name) {
    const e = S.epgCache.get(name);
    if (!e) return null;
    if (Date.now() - e.ts > 30 * 60 * 1000) { S.epgCache.delete(name); return null; }
    return e.programs;
  }

  async function loadEpgForChannel(ch, silent) {
    if (!ch) return;
    if (S.m3uMode) {
      // M3U 模式：从 x-tvg-url 指定的 XMLTV 节目单按顺序匹配
      const cacheKey = 'm3u:' + ch.id;
      const hit = cachedEpg(cacheKey);
      if (hit) {
        if (S.currentChannelId === ch.id) { S.currentEpgPrograms = hit; if (!S.catchup) updateOsdEpg(); }
        if (S.activePanel === 'epg' && S.epgChannelId === ch.id) {
          S.epgList = todayPrograms(hit); S.epgLoading = false;
          const live = findLiveProgram(hit); S.epgFocus = live >= 0 ? live : 0;
          renderEpg();
        }
        return;
      }
      if (!S.m3uEpgUrls.length) {
        if (S.currentChannelId === ch.id) S.currentEpgPrograms = [];
        if (S.activePanel === 'epg' && S.epgChannelId === ch.id) { S.epgList = []; S.epgLoading = false; renderEpg(); }
        updateOsdEpg();
        return;
      }
      if (S.activePanel === 'epg' && S.epgChannelId === ch.id && !silent) { S.epgLoading = true; renderEpg(); }
      let programs = [];
      try {
        const epg = await ensureM3uEpg();
        if (!S.m3uMode) return;
        programs = findM3uPrograms(epg, ch);
      } catch (e) { log('m3u epg failed', e); programs = []; }
      S.epgCache.set(cacheKey, { ts: Date.now(), programs });
      if (S.currentChannelId === ch.id) {
        S.currentEpgPrograms = programs;
        if (!S.catchup) updateOsdEpg();
        if (S.osdVisible) updateOsdProgress();
      }
      if (S.activePanel === 'epg' && S.epgChannelId === ch.id) {
        S.epgList = todayPrograms(programs); S.epgLoading = false;
        const live = findLiveProgram(S.epgList);
        S.epgFocus = live >= 0 ? live : 0;
        renderEpg();
        scrollEpgFocusIntoView();
      }
      return;
    }
    const cached = cachedEpg(ch.name);
    if (cached) {
      if (ch.id === S.currentChannelId) S.currentEpgPrograms = cached;
      if (S.activePanel === 'epg' && S.epgChannelId === ch.id) { S.epgList = todayPrograms(cached); S.epgLoading = false; renderEpg(); }
      updateOsdEpg();
      return;
    }
    if (S.activePanel === 'epg' && S.epgChannelId === ch.id && !silent) { S.epgLoading = true; renderEpg(); }
    try {
      const json = await api(`epg?channel_id=${encodeURIComponent(ch.name)}`);
      const programs = (json.code === 0 && Array.isArray(json.data)) ? json.data : [];
      S.epgCache.set(ch.name, { ts: Date.now(), programs });
      if (S.currentChannelId === ch.id) {
        S.currentEpgPrograms = programs;
        if (!S.catchup) updateOsdEpg();
        if (S.osdVisible) updateOsdProgress();
      }
      if (S.activePanel === 'epg' && S.epgChannelId === ch.id) {
        S.epgList = todayPrograms(programs); S.epgLoading = false;
        const live = findLiveProgram(S.epgList);
        S.epgFocus = live >= 0 ? live : 0;
        renderEpg();
      }
    } catch (e) {
      if (S.activePanel === 'epg' && S.epgChannelId === ch.id) { S.epgLoading = false; S.epgList = []; renderEpg(); }
    }
  }

  function openEpg() {
    const ch = currentChannel();
    if (!ch) return;
    closeAllPanels();
    S.activePanel = 'epg';
    S.epgChannelId = ch.id;
    S.epgFocus = 0;
    el.epgMenu.classList.remove('hidden');
    if (S.m3uMode) {
      const hit = cachedEpg('m3u:' + ch.id);
      const programs = todayPrograms(hit || S.currentEpgPrograms || []);
      S.epgList = programs;
      S.epgLoading = !programs.length && S.m3uEpgUrls.length > 0;
      const live = findLiveProgram(programs);
      S.epgFocus = live >= 0 ? live : 0;
      renderEpg();
      if (!programs.length && S.m3uEpgUrls.length) loadEpgForChannel(ch, false);
      scrollEpgFocusIntoView();
      return;
    }
    const cached = cachedEpg(ch.name);
    if (cached) {
      S.epgList = todayPrograms(cached); S.epgLoading = false;
      const live = findLiveProgram(S.epgList);
      S.epgFocus = live >= 0 ? live : 0;
      renderEpg();
    } else {
      S.epgList = todayPrograms(S.currentEpgPrograms || []); S.epgLoading = true;
      const live = findLiveProgram(S.epgList);
      S.epgFocus = live >= 0 ? live : 0;
      renderEpg();
      loadEpgForChannel(ch, false);
    }
    scrollEpgFocusIntoView();
  }

  function closeEpg() {
    el.epgMenu.classList.add('hidden');
    S.activePanel = null;
    S.epgLoading = false;
    S.panelClosedAt = Date.now();
  }

  // 节目单按日期分组：昨天 / 今天 / 明天 + 月日 星期
  function epgDayKey(d) { return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`; }
  // 节目单面板只显示今天的节目
  function todayPrograms(programs) {
    const tk = epgDayKey(new Date());
    return (programs || []).filter((p) => { const d = parseLocalTime(p.start_time); return d && epgDayKey(d) === tk; });
  }
  function epgDayLabel(d) {
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    const tmrw = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
    const wd = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getDay()];
    const md = `${d.getMonth() + 1}月${d.getDate()}日 ${wd}`;
    const k = epgDayKey(d);
    if (k === epgDayKey(today)) return `今天 · ${md}`;
    if (k === epgDayKey(yest)) return `昨天 · ${md}`;
    if (k === epgDayKey(tmrw)) return `明天 · ${md}`;
    return md;
  }

  // 把正在播放（回看中则为回看的）节目滚动到节目单可视区域的竖向正中
  function centerEpgPlaying() {
    const list = el.epgList;
    if (!list || !list.clientHeight) return;
    const node = list.querySelector('.epg-item.playing')
      || list.querySelector(`.epg-item[data-idx="${S.epgFocus}"]`)
      || list.querySelector('.epg-item');
    if (!node) return;
    const lr = list.getBoundingClientRect(), nr = node.getBoundingClientRect();
    const delta = (nr.top + nr.height / 2) - (lr.top + lr.height / 2);
    list.scrollTop = Math.max(0, list.scrollTop + delta);
  }

  function renderEpg() {
    el.epgLoading.classList.toggle('hidden', !S.epgLoading);
    if (S.epgLoading && !S.epgList.length) { el.epgList.innerHTML = ''; el.epgEmpty.classList.add('hidden'); return; }
    const programs = S.epgList || [];
    if (!programs.length) { el.epgList.innerHTML = ''; el.epgEmpty.classList.toggle('hidden', S.epgLoading); return; }
    el.epgEmpty.classList.add('hidden');
    const ch = currentChannel();
    const support = !!(ch && (ch.support_catchup || getLines(ch).some(l => l.support_catchup)));
    const liveIdx = findLiveProgram(programs);
    const now = Date.now();
    const catchupIdx = S.catchup && ch && ch.id === S.currentChannelId ? programs.findIndex(p => p.start_time === S.catchup.startTime) : -1;
    const playingIdx = catchupIdx >= 0 ? catchupIdx : liveIdx;
    let html = '';
    let lastDayKey = '';
    programs.forEach((p, i) => {
      const pd = parseLocalTime(p.start_time);
      if (pd) {
        const dk = epgDayKey(pd);
        if (dk !== lastDayKey) {
          lastDayKey = dk;
          html += `<div class="epg-date">${esc(epgDayLabel(pd))}</div>`;
        }
      }
      const isLive = (() => { const s = parseLocalTime(p.start_time), e = parseLocalTime(p.end_time); return s && e && now >= s.getTime() && now < e.getTime(); })();
      const past = i < liveIdx || (liveIdx === -1 && i < programs.length);
      const canCatch = support && !isLive && past && p !== programs[liveIdx];
      let title = p.title || '';
      let suffix = '';
      if (i === playingIdx) suffix = catchupIdx >= 0 ? ' (回看中)' : ' (正在播出)';
      let badge = '';
      if (suffix) badge = `<span class="e-now">${catchupIdx >= 0 ? '回看中' : '正在播出'}</span>`;
      else if (canCatch) badge = `<span class="e-badge">可回看</span>`;
      html += `<div class="epg-item${i === playingIdx ? ' playing' : ''}${i === S.epgFocus ? ' focused' : ''}" data-idx="${i}">
        <span class="playing-bar"></span>
        <span class="e-time">${esc(hhmm(p.start_time))}</span>
        <span class="e-title">${esc(title + suffix)}</span>${badge}
      </div>`;
    });
    el.epgList.innerHTML = html;
    Array.from(el.epgList.querySelectorAll('.epg-item')).forEach((node) => {
      node.onclick = () => { S.epgFocus = Number(node.dataset.idx); selectEpgProgram(S.epgFocus); };
      node.onmouseenter = () => { S.epgFocus = Number(node.dataset.idx); renderEpgFocusOnly(); };
    });
    centerEpgPlaying();
  }

  function renderEpgFocusOnly() {
    Array.from(el.epgList.querySelectorAll('.epg-item')).forEach((node) => {
      node.classList.toggle('focused', Number(node.dataset.idx) === S.epgFocus);
    });
  }

  function scrollEpgFocusIntoView() {
    const node = el.epgList.querySelector(`.epg-item[data-idx="${S.epgFocus}"]`);
    if (node && node.scrollIntoView) node.scrollIntoView({ block: 'nearest' });
  }

  // 回看中返回当前频道直播（信息栏「返回直播」按钮 / 节目单里点「正在播出」的节目）
  function returnToLive() {
    const ch = currentChannel();
    if (!ch || !S.catchup) return;
    S.catchup = null;
    S.isVod = false;
    S.paused = false;
    S.vodSeeking = false;
    S.osdInfoText = '';
    S.coreRetryLevel = 0;
    S.vodDur = 0; S.vodCur = 0;
    stopSeek();
    // 解除回看暂停状态并清除旧播放进度/定时器，再重新加载直播流
    try { engine.pause(false); } catch (_) { /* ignore */ }
    loadEpgForChannel(ch, true);
    showOsd();
    playCurrentLine();
  }

  function selectEpgProgram(i) {
    const ch = currentChannel(); const programs = S.epgList || [];
    const p = programs[i];
    if (!ch || !p) return;
    const support = !!(ch.support_catchup || getLines(ch).some(l => l.support_catchup));
    const liveIdx = findLiveProgram(programs);
    const isLive = liveIdx === i;
    const past = i < liveIdx || (liveIdx === -1 && i < programs.length);
    if (isLive) { closeEpg(); if (S.catchup) returnToLive(); else showOsd(); return; }
    if (!support || !past) { toast('该频道不支持回看'); return; }
    const s = parseLocalTime(p.start_time), e = parseLocalTime(p.end_time);
    if (!s || !e) { toast('节目时间无效'); return; }
    S.catchup = {
      startTime: p.start_time, endTime: p.end_time, title: p.title || '',
      startUnix: Math.floor(s.getTime() / 1000), endUnix: Math.floor(e.getTime() / 1000)
    };
    if (S.m3uMode) {
      const lines = getLines(ch);
      S.catchup.candidates = buildM3uCatchupUrls(ch, lines[0] || {}, S.catchup);
      S.catchup.tryIndex = 0;
      if (!S.catchup.candidates.length) { S.catchup = null; toast('该频道不支持回看'); return; }
    }
    closeEpg();
    S.coreRetryLevel = 0;
    S.currentLineIndex = 0;
    showOsd();
    playCurrentLine();
  }

  // ───────────────────────────── 换台面板 ─────────────────────────────
  function openZapping(focusOnGroups, resetToPlaying) {
    if (!S.channels.length) { toast('暂无可用频道'); return; }
    closeAllPanels();
    S.activePanel = 'zapping';
    const playing = currentChannel();
    if (resetToPlaying !== false) S.currentGroupId = playing ? (playing.group_id || 0) : 0;
    refilter();
    S.zFocus = focusOnGroups ? 'groups' : 'channels';
    S.zGroupIndex = Math.max(0, S.groups.findIndex(g => g.id === S.currentGroupId));
    const ci = S.filtered.findIndex(c => c.id === S.currentChannelId);
    S.zChannelIndex = ci >= 0 ? ci : 0;
    el.zappingMenu.classList.remove('hidden');
    renderZapping();
    scrollGroupIntoView(); scrollChannelIntoView();
    resetZapHideTimer();
  }

  function closeZapping() {
    el.zappingMenu.classList.add('hidden');
    clearTimeout(S.zHideTimer); clearTimeout(S.zGroupTimer);
    if (S.activePanel === 'zapping') S.activePanel = null;
    S.panelClosedAt = Date.now();
  }

  function resetZapHideTimer() {
    clearTimeout(S.zHideTimer);
    S.zHideTimer = setTimeout(() => { if (S.activePanel === 'zapping') closeZapping(); }, ZAP_HIDE_MS);
  }

  function renderZapping() {
    renderGroupList(); renderChannelList();
  }

  function renderZappingIfOpen() {
    if (S.activePanel === 'zapping') renderZapping();
  }

  function renderGroupList() {
    let html = '';
    S.groups.forEach((g, i) => {
      const cls = `group-item${g.id === S.currentGroupId ? ' selected' : ''}${S.zFocus === 'groups' && i === S.zGroupIndex ? ' focused' : ''}`;
      html += `<div class="${cls}" data-idx="${i}"><span class="indicator"></span><span class="gname">${esc(g.name)}</span></div>`;
    });
    el.groupList.innerHTML = html;
    Array.from(el.groupList.children).forEach((node) => {
      node.onclick = () => {
        S.zGroupIndex = Number(node.dataset.idx);
        S.zFocus = 'channels';
        applyGroupFocus();
        renderZapping();
        scrollChannelIntoView();
        resetZapHideTimer();
      };
    });
  }

  function renderChannelList() {
    const list = S.filtered || [];
    if (!list.length) { el.channelList.innerHTML = '<div class="no-data">暂无频道</div>'; return; }
    let html = '';
    list.forEach((ch, i) => {
      const lines = getLines(ch);
      const playing = ch.id === S.currentChannelId;
      const focused = S.zFocus === 'channels' && i === S.zChannelIndex;
      const pct = dynamicPercent(ch);
      const epgText = ch.current_epg || ch.description || '';
      const logo = (S.prefs.show_channel_logo && ch.logo) ? `<img class="c-logo" src="${esc(absUrl(ch.logo))}" onerror="this.style.visibility='hidden'">` : '';
      const badge = lines.length && lines[0].stream_type ? `<span class="c-badge">${esc(String(lines[0].stream_type).toUpperCase())}</span>` : '';
      const star = ch.is_favorite ? '<span class="c-star">★</span>' : '';
      const epgBar = (ch.current_epg && ch.current_epg.trim()) ? `<div class="c-epg-bar"><div style="width:${pct}%"></div></div>` : '';
      html += `<div class="channel-item${playing ? ' playing' : ''}${focused ? ' focused' : ''}" data-idx="${i}">
        <span class="playing-bar"></span>
        <span class="c-num">${pad3((ch.globalIndex ?? i) + 1)}</span>
        ${logo}
        <div class="c-main">
          <div class="c-name">${esc(ch.name)}</div>
          ${epgText ? `<div class="c-epg">${esc(epgText)}</div>` : ''}
          ${epgBar}
        </div>
        ${badge}${star}
      </div>`;
    });
    el.channelList.innerHTML = html;
    Array.from(el.channelList.children).forEach((node) => {
      node.onclick = () => {
        const i = Number(node.dataset.idx);
        const ch = S.filtered[i];
        if (!ch) return;
        closeZapping();
        playChannel(S.channels.indexOf(ch));
      };
      node.onmouseenter = () => {
        if (S.zFocus !== 'channels' || S.zChannelIndex !== Number(node.dataset.idx)) {
          S.zFocus = 'channels'; S.zChannelIndex = Number(node.dataset.idx);
          renderGroupList(); renderChannelListFocusOnly(); scrollChannelIntoView();
        }
      };
    });
  }

  function renderChannelListFocusOnly() {
    const nodes = el.channelList.children;
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i]; if (!n.classList) continue;
      n.classList.toggle('focused', S.zFocus === 'channels' && i === S.zChannelIndex);
    }
  }

  function scrollGroupIntoView() {
    const node = el.groupList.children[S.zGroupIndex];
    if (node && node.scrollIntoView) node.scrollIntoView({ block: 'nearest' });
  }
  function scrollChannelIntoView() {
    const node = el.channelList.children[S.zChannelIndex];
    if (node && node.scrollIntoView) node.scrollIntoView({ block: 'nearest' });
  }

  function scheduleGroupApply() {
    clearTimeout(S.zGroupTimer);
    S.zGroupTimer = setTimeout(() => {
      if (S.activePanel !== 'zapping') return;
      applyGroupFocus();
    }, 240);
  }

  function applyGroupFocus() {
    clearTimeout(S.zGroupTimer);
    const g = S.groups[S.zGroupIndex];
    if (!g) return;
    if (g.id !== S.currentGroupId) {
      S.currentGroupId = g.id;
      refilter();
      const ci = S.filtered.findIndex(c => c.id === S.currentChannelId);
      S.zChannelIndex = ci >= 0 ? ci : 0;
    }
    renderZapping();
    scrollGroupIntoView(); scrollChannelIntoView();
  }

  // ───────────────────────────── 线路选择 ─────────────────────────────
  function openLineMenu() {
    const ch = currentChannel();
    if (!ch) return;
    const lines = getLines(ch);
    if (lines.length <= 1) { toast('当前频道只有一条线路'); return; }
    closeAllPanels();
    S.activePanel = 'line';
    S.lineFocus = S.currentLineIndex;
    renderLineMenu();
    el.lineMenu.classList.remove('hidden');
  }
  function closeLineMenu() {
    el.lineMenu.classList.add('hidden');
    if (S.activePanel === 'line') S.activePanel = null;
  }
  function renderLineMenu() {
    const ch = currentChannel(); const lines = ch ? getLines(ch) : [];
    let html = '';
    lines.forEach((l, i) => {
      const t = (l.stream_type || 'auto').toUpperCase();
      const cur = i === S.currentLineIndex;
      html += `<div class="line-item${cur ? ' current' : ''}${i === S.lineFocus ? ' focused' : ''}" data-idx="${i}">线路 ${i + 1} (${esc(t)})${cur ? ' - 当前' : ''}</div>`;
    });
    el.lineList.innerHTML = html;
    Array.from(el.lineList.children).forEach((n) => {
      n.onclick = () => { S.lineFocus = Number(n.dataset.idx); selectLine(S.lineFocus); };
    });
    const f = el.lineList.children[S.lineFocus]; if (f) f.scrollIntoView({ block: 'nearest' });
  }
  function selectLine(i) {
    const ch = currentChannel();
    if (!ch) return;
    if (i !== S.currentLineIndex) {
      S.currentLineIndex = i;
      S.catchup = null; S.coreRetryLevel = 0;
      mp.memory.updateLine(ch.id, i);
      toast(`已手动切换至线路 ${i + 1}`);
      closeLineMenu();
      showOsd();
      playCurrentLine();
    } else closeLineMenu();
  }

  // ───────────────────────────── 音轨 / 字幕 ─────────────────────────────
  function openTrackMenu(type) {
    if (!currentChannel()) return;
    let tracks = type === 'subtitle' ? engine.getSubtitleTracks() : engine.getAudioTracks();
    if (!tracks.length) { toast(type === 'subtitle' ? '当前流没有可切换的字幕' : '当前流没有可切换的音轨'); return; }
    closeAllPanels();
    S.activePanel = 'track'; S.trackType = type;
    if (type === 'subtitle') {
      tracks = [{ index: -1, label: '关闭字幕', active: !tracks.some(t => t.active) }, ...tracks];
    }
    S.trackItems = tracks;
    let fi = tracks.findIndex(t => t.active);
    S.trackFocus = fi >= 0 ? fi : 0;
    el.trackMenuTitle.textContent = type === 'subtitle' ? '选择字幕' : '选择音轨';
    renderTrackMenu();
    el.trackMenu.classList.remove('hidden');
  }
  function closeTrackMenu() {
    el.trackMenu.classList.add('hidden');
    if (S.activePanel === 'track') S.activePanel = null;
  }
  function renderTrackMenu() {
    const tracks = S.trackItems || [];
    let html = '';
    tracks.forEach((t, i) => {
      html += `<div class="track-item${t.active ? ' current' : ''}${i === S.trackFocus ? ' focused' : ''}${t.index < 0 ? ' none' : ''}" data-idx="${i}">${esc(t.label)}${t.active ? ' ✓' : ''}</div>`;
    });
    el.trackList.innerHTML = html;
    Array.from(el.trackList.children).forEach((n) => { n.onclick = () => { S.trackFocus = Number(n.dataset.idx); selectTrack(S.trackFocus); }; });
    const f = el.trackList.children[S.trackFocus]; if (f) f.scrollIntoView({ block: 'nearest' });
  }
  function selectTrack(i) {
    const t = (S.trackItems || [])[i];
    const ch = currentChannel();
    if (!t || !ch) return;
    if (S.trackType === 'audio') {
      const r = engine.selectAudioTrack(t.index);
      if (r) { mp.memory.updateTracks(ch.id, r.id, null); toast(`已切换音轨: ${r.label}`); }
    } else {
      const r = engine.selectSubtitleTrack(t.index);
      if (r) { mp.memory.updateTracks(ch.id, null, r.id); toast(t.index < 0 ? '已关闭字幕' : `已切换字幕: ${r.label}`); }
    }
    closeTrackMenu();
    showOsd();
  }

  // ───────────────────────────── 设置面板 ─────────────────────────────
  // 解码模式 / 渲染后端 / 杜比透传 / 缓存时长变更后，立即以新参数重播当前流（主进程会按需重启 mpv）
  function replayForOptionChange(delay = 250) {
    if (S.authVisible || !S.mainStarted) return;
    const ch = currentChannel();
    if (!ch) return;
    S.coreRetryLevel = 0;
    clearTimeout(S.replayTimer);
    S.replayTimer = setTimeout(() => {
      if (S.authVisible || !S.mainStarted) return;
      if (S.currentChannelId === ch.id) playCurrentLine();
    }, delay);
  }

  function settingsSchema() {
    const p = S.prefs; const ch = currentChannel(); const mem = S.currentMem || {};
    const independent = mem.decoderMode != null && mem.playerCore != null;
    const dec = independent ? mem.decoderMode : (p.decoder_mode || 0);
    const core = independent ? mem.playerCore : (p.player_core || 0);
    const hasCh = !!ch;
    const onoffOptions = () => [{ label: '关闭', value: false }, { label: '开启', value: true }];
    const winMode = () => S.pipMode ? 2 : (document.body.classList.contains('is-fullscreen') ? 1 : 0);
    return [
      { section: '播放与画面' },
      { id: 'volume', label: '音量', kind: 'slider', min: 0, max: 100, step: 1, num: () => Number(p.volume == null ? 100 : p.volume), display: (v) => `${v}%`, set: (v) => setPref('volume', v) },
      { id: 'audio_passthrough', label: '杜比音频', kind: 'choice', options: onoffOptions(), current: () => p.audio_passthrough ? 1 : 0, value: () => ONOFF[p.audio_passthrough ? 1 : 0], set: (v) => { setPref('audio_passthrough', v); renderSettings(); replayForOptionChange(); } },
      { id: 'brightness', label: '画面亮度', kind: 'slider', min: 10, max: 100, step: 2, num: () => Number(p.brightness ?? 100), display: (v) => `${v}%`, set: (v) => setPref('brightness', v) },
      { id: 'scale', label: '画面比例', kind: 'choice', options: SCALE_ORDER.map((m) => ({ label: SCALE_NAMES[m], value: m })), current: () => Math.max(0, SCALE_ORDER.indexOf(p.scale_mode || 0)), value: () => SCALE_NAMES[p.scale_mode] || '原始比例', set: (v) => { setPref('scale_mode', v); renderSettings(); } },
      { id: 'decoder', label: '解码模式', kind: 'choice', options: DECODER_NAMES.map((n, i) => ({ label: n, value: i })), current: () => dec, value: () => DECODER_NAMES[dec] || '自动识别', set: async (v) => {
          if (independent) { await mp.memory.updateDecoder(ch.id, v); S.currentMem.decoderMode = v; }
          else await setPref('decoder_mode', v);
          renderSettings();
          replayForOptionChange();
        } },
      { id: 'core', label: '播放内核', kind: 'choice', options: CORE_NAMES.map((n, i) => ({ label: n, value: i })), current: () => core, value: () => CORE_NAMES[core] || '自动选择', set: async (v) => {
          if (independent) { await mp.memory.updateCore(ch.id, v); S.currentMem.playerCore = v; }
          else await setPref('player_core', v);
          renderSettings();
          replayForOptionChange();
        } },
      { id: 'independent', label: '独立记忆', kind: 'choice', options: [{ label: '跟随系统', value: false }, { label: '专属配置', value: true }], current: () => independent ? 1 : 0, value: () => independent ? '专属配置' : '跟随系统', set: async (on) => {
          if (!hasCh) { toast('当前没有播放中的频道'); return; }
          await mp.memory.setIndependent(ch.id, on, dec, core);
          S.currentMem = (await mp.memory.get(ch.id)) || {};
          toast(on ? '已为当前频道启用专属配置' : '当前频道已恢复跟随系统');
          renderSettings();
        } },
      { id: 'window_mode', label: '全屏/画中画', kind: 'choice',
        options: [{ label: '未开启', value: 0 }, { label: '全屏', value: 1 }, { label: '画中画', value: 2 }],
        current: winMode,
        value: () => ['未开启', '全屏', '画中画'][winMode()],
        set: async (v) => {
          // 0=未开启 1=全屏 2=画中画：按目标状态退出/进入，保持三者互斥
          try {
            if (v === 2) {
              if (document.body.classList.contains('is-fullscreen')) await toggleFullscreenState();
              if (!S.pipMode) await enterPipMode();
            } else if (v === 1) {
              if (S.pipMode) await exitPipMode();
              if (!document.body.classList.contains('is-fullscreen')) await toggleFullscreenState();
            } else {
              if (S.pipMode) await exitPipMode();
              if (document.body.classList.contains('is-fullscreen')) await toggleFullscreenState();
            }
          } catch (_) { /* ignore */ }
          if (S.activePanel === 'settings') renderSettings();
        } },

      { section: '网络' },
      { id: 'network_cache_ms', label: '网络缓存时长', kind: 'slider', min: 0, max: 100, step: 1, num: () => Number(p.network_cache_ms) || 0, display: (v) => v === 0 ? '自动' : `${v * 50} ms`, set: (v) => { setPref('network_cache_ms', v); replayForOptionChange(900); } },
      { id: 'm3u_source', label: 'M3U 播放列表', kind: 'action', value: () => {
          if (!S.m3uMode) return '未启用';
          const src = String(S.m3uSource || '');
          const shown = /^https?:\/\//i.test(src) ? src.replace(/^https?:\/\//i, '') : src;
          return shown.length > 26 ? shown.slice(0, 25) + '…' : (shown || '已启用');
        }, act: () => openM3UDialog(true) },
      { id: 'server', label: '服务器地址', kind: 'action', value: () => S.serverUrl.replace(/^https?:\/\//, ''), act: openServerDialog },

      { section: '界面显示' },
      { id: 'show_channel_logo', label: '显示频道台标', kind: 'choice', options: [{ label: '隐藏', value: false }, { label: '显示', value: true }], current: () => p.show_channel_logo ? 1 : 0, value: () => p.show_channel_logo ? '显示' : '隐藏', set: (v) => { setPref('show_channel_logo', v); updateOsdBase(); renderZappingIfOpen(); renderSettings(); } },
      { id: 'time_show_mode', label: '时间显示', kind: 'choice', options: TIME_NAMES.map((n, i) => ({ label: n, value: i })), current: () => p.time_show_mode || 0, value: () => TIME_NAMES[p.time_show_mode || 0], set: (v) => { setPref('time_show_mode', v); updateTimeOverlay(); renderSettings(); } },
      { id: 'global_progress_bar', label: '全局进度条显示', kind: 'choice', options: PROGRESS_NAMES.map((n, i) => ({ label: n, value: i })), current: () => p.global_progress_bar || 0, value: () => PROGRESS_NAMES[p.global_progress_bar || 0], set: (v) => { setPref('global_progress_bar', v); updateGlobalProgress(); renderSettings(); } },

      { section: '系统' },
      { id: 'reverse_channel_keys', label: '换台按键反转', kind: 'choice', options: onoffOptions(), current: () => p.reverse_channel_keys ? 1 : 0, value: () => p.reverse_channel_keys ? '开启' : '关闭', set: (v) => { setPref('reverse_channel_keys', v); renderSettings(); } },
      { id: 'logs', label: '日志文件', kind: 'action', value: () => '打开 ›', act: async () => {
          try {
            const r = await mp.app.openLogs();
            if (r && r.path) toast(`已打开日志文件夹：${r.path}`, 2200);
            else toast('无法打开日志文件夹', 2000);
          } catch (_) { toast('无法打开日志文件夹', 2000); }
        } },
      { id: 'about', label: '关于本机', kind: 'action', value: () => '›', act: openAbout }
    ];
  }

  function settingsFocusable() {
    return S.schema.filter(it => !it.section);
  }

  function openSettings(px, py) {
    // 未连上服务器（认证页）也能打开设置菜单：面板浮在认证页之上（见 styles.css .settings.on-auth）
    closeAllPanels();
    S.activePanel = 'settings';
    S.settingsFocus = 0;
    closeSettingsFlyout();
    // 设置菜单跟随鼠标位置弹出：优先用右键时的坐标，键盘/程序打开时用最近一次鼠标位置，都没有则停靠右侧
    const ax = (typeof px === 'number') ? px : S.mouseX;
    const ay = (typeof py === 'number') ? py : S.mouseY;
    S.settingsAnchor = (ax != null && ay != null) ? { x: ax, y: ay } : null;
    el.settingsMenu.classList.toggle('on-auth', !!S.authVisible);
    el.settingsMenu.classList.toggle('floating', !!S.settingsAnchor);
    el.settingsMenu.style.left = '';
    el.settingsMenu.style.top = '';
    el.settingsMenu.classList.remove('hidden');
    renderSettings();
  }

  function closeSettings() {
    closeSettingsFlyout();
    el.settingsMenu.classList.add('hidden');
    if (S.activePanel === 'settings') S.activePanel = null;
  }

  function toggleSettings(px, py) {
    if (S.activePanel === 'settings') closeSettings();
    else openSettings(px, py);
  }

  // 按鼠标锚点摆放浮动的设置面板：默认在光标右下方弹出，放不下时向左/向上翻转，最后夹在视口内
  function positionSettingsMenu() {
    const m = el.settingsMenu;
    if (!m || m.classList.contains('hidden')) return;
    if (!S.settingsAnchor) { m.style.left = ''; m.style.top = ''; return; }
    const gap = 3, margin = 3;
    const vw = window.innerWidth || 1280, vh = window.innerHeight || 720;
    const w = m.offsetWidth || 400;
    const h = Math.min(m.offsetHeight || 360, vh - margin * 2);
    let x = S.settingsAnchor.x + gap;
    let y = S.settingsAnchor.y + gap;
    if (x + w > vw - margin) x = S.settingsAnchor.x - w - gap;
    if (y + h > vh - margin) y = S.settingsAnchor.y - h - gap;
    x = clamp(x, margin, Math.max(margin, vw - w - margin));
    y = clamp(y, margin, Math.max(margin, vh - h - margin));
    m.style.left = `${Math.round(x)}px`;
    m.style.top = `${Math.round(y)}px`;
  }

  let settingsFocusables = [];

  function renderSettings() {
    S.schema = settingsSchema();
    settingsFocusables = S.schema.filter(it => !it.section);
    if (S.settingsFocus >= settingsFocusables.length) S.settingsFocus = settingsFocusables.length - 1;
    if (S.settingsFocus < 0) S.settingsFocus = 0;
    if (S.settingsFlyout && !settingsFocusables.some(x => x.id === S.settingsFlyout.id && x.kind === 'choice')) closeSettingsFlyout();
    let fi = -1;
    let html = '';
    S.schema.forEach((it) => {
      if (it.section) { html += `<div class="set-section">${esc(it.section)}</div>`; return; }
      fi++;
      const focused = fi === S.settingsFocus;
      if (it.kind === 'slider') {
        const v = it.num();
        html += `<div class="set-item${focused ? ' focused' : ''}" data-fi="${fi}">
          <span class="s-label">${esc(it.label)}</span>
          <span class="set-slider"><input type="range" min="${it.min}" max="${it.max}" step="${it.step}" value="${v}" data-fi="${fi}" data-sid="${it.id}"><span class="s-val-num" id="sval-${it.id}">${esc(it.display(v))}</span></span>
        </div>`;
      } else {
        const arrowCls = it.kind === 'action' ? ' arrow' : (it.kind === 'choice' ? ' choice' : '');
        html += `<div class="set-item${arrowCls}${focused ? ' focused' : ''}" data-fi="${fi}">
          <span class="s-label">${esc(it.label)}</span><span class="s-value">${esc(it.value())}</span>
        </div>`;
      }
    });
    el.settingsList.innerHTML = html;

    Array.from(el.settingsList.querySelectorAll('.set-item')).forEach((node) => {
      const i = Number(node.dataset.fi);
      node.onmouseenter = () => {
        S.settingsFocus = i; renderSettingsFocusOnly();
        const hoverIt = settingsFocusables[i];
        // 纯鼠标：悬停到多选项上，自动在设置面板右侧（放不下则左侧）展开选项浮层
        if (hoverIt && hoverIt.kind === 'choice') scheduleSettingsFlyout(hoverIt, node);
        else scheduleSettingsFlyoutClose();
      };
      node.onclick = (ev) => {
        if (ev.target && ev.target.tagName === 'INPUT') return;
        S.settingsFocus = i; renderSettingsFocusOnly();
        const it = settingsFocusables[i];
        if (it && it.kind === 'choice') openSettingsFlyout(it, node);
        else activateSetting(i);
      };
    });
    Array.from(el.settingsList.querySelectorAll('input[type=range]')).forEach((inp) => {
      const it = settingsFocusables[Number(inp.dataset.fi)];
      inp.oninput = () => {
        const v = Number(inp.value);
        const lab = el.settingsList.querySelector(`#sval-${it.id}`);
        if (lab) lab.textContent = it.display(v);
        it.set(v);
      };
      inp.onchange = () => { renderSettingsFocusOnly(); };
      inp.onfocus = () => { S.settingsFocus = Number(inp.dataset.fi); renderSettingsFocusOnly(); };
    });
    const focusedNode = el.settingsList.querySelector('.set-item.focused');
    if (focusedNode && focusedNode.scrollIntoView) focusedNode.scrollIntoView({ block: 'nearest' });
    positionSettingsMenu();
  }

  function renderSettingsFocusOnly() {
    const nodes = el.settingsList.querySelectorAll('.set-item');
    nodes.forEach((n) => n.classList.toggle('focused', Number(n.dataset.fi) === S.settingsFocus));
  }

  // ── 多选项的侧边选项浮层（悬停或点击条目时贴着设置面板左/右侧展开） ──
  function currentSettingsFlyout() {
    if (!S.settingsFlyout) return null;
    const it = settingsFocusables.find(x => x.id === S.settingsFlyout.id);
    if (!it || it.kind !== 'choice') { S.settingsFlyout = null; return null; }
    return it;
  }

  function closeSettingsFlyout() {
    clearTimeout(S.settingsFlyoutTimer);
    clearTimeout(S.settingsFlyoutCloseTimer);
    S.settingsFlyout = null;
    if (el.settingsFlyout) {
      el.settingsFlyout.classList.add('hidden');
      el.settingsFlyout.innerHTML = '';
    }
  }

  function scheduleSettingsFlyout(it, node) {
    clearTimeout(S.settingsFlyoutCloseTimer);
    if (S.settingsFlyout && S.settingsFlyout.id === it.id) { clearTimeout(S.settingsFlyoutTimer); return; }
    clearTimeout(S.settingsFlyoutTimer);
    S.settingsFlyoutTimer = setTimeout(() => {
      if (S.activePanel !== 'settings') return;
      const fi = settingsFocusables.findIndex(x => x.id === it.id);
      const row = el.settingsList.querySelector(`.set-item[data-fi="${fi}"]`) || node;
      openSettingsFlyout(it, row);
    }, 90);
  }

  function scheduleSettingsFlyoutClose() {
    clearTimeout(S.settingsFlyoutTimer);
    clearTimeout(S.settingsFlyoutCloseTimer);
    S.settingsFlyoutCloseTimer = setTimeout(() => {
      if (S.settingsFlyout) closeSettingsFlyout();
    }, 220);
  }

  function openSettingsFlyout(it, node, focusIdx) {
    if (!it || it.kind !== 'choice' || S.activePanel !== 'settings') return;
    clearTimeout(S.settingsFlyoutTimer);
    clearTimeout(S.settingsFlyoutCloseTimer);
    const rect = node && node.getBoundingClientRect ? node.getBoundingClientRect() : null;
    if (rect) {
      S.settingsFlyoutAnchor = { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
    } else if (S.settingsAnchor) {
      const x = S.settingsAnchor.x, y = S.settingsAnchor.y;
      S.settingsFlyoutAnchor = { left: x, right: x, top: y, bottom: y };
    } else {
      S.settingsFlyoutAnchor = null;
    }
    const n = it.options ? it.options.length : 0;
    if (!n) return;
    const cur = Number(it.current ? it.current() : 0) || 0;
    S.settingsFlyout = {
      id: it.id,
      focus: clamp(typeof focusIdx === 'number' ? focusIdx : cur, 0, n - 1)
    };
    el.settingsFlyout.classList.remove('hidden');
    renderSettingsFlyout();
  }

  function positionSettingsFlyout() {
    const f = el.settingsFlyout;
    if (!f || f.classList.contains('hidden')) return;
    const a = S.settingsFlyoutAnchor;
    if (!a) return;
    const gap = 3, margin = 3;
    const vw = window.innerWidth || 1280, vh = window.innerHeight || 720;
    const w = f.offsetWidth || 200;
    const h = Math.min(f.offsetHeight || 200, vh - margin * 2);
    // 默认贴在设置面板右侧；右侧放不下时翻到左侧，垂直方向与触发项顶部对齐并夹在视口内
    let x = a.right + gap;
    if (x + w > vw - margin) x = a.left - w - gap;
    x = clamp(x, margin, Math.max(margin, vw - w - margin));
    let y = a.top - 8;
    y = clamp(y, margin, Math.max(margin, vh - h - margin));
    f.style.left = `${Math.round(x)}px`;
    f.style.top = `${Math.round(y)}px`;
  }

  function renderSettingsFlyout() {
    const it = currentSettingsFlyout();
    if (!it) { closeSettingsFlyout(); return; }
    const cur = Number(it.current ? it.current() : 0) || 0;
    let html = `<div class="sub-head"><span class="sub-title">${esc(it.label)}</span></div><div class="sub-list">`;
    it.options.forEach((op, i) => {
      const cls = (i === cur ? ' current' : '') + (i === S.settingsFlyout.focus ? ' focused' : '');
      html += `<div class="sub-item${cls}" data-oi="${i}"><span class="sub-check">${i === cur ? '✓' : ''}</span><span class="sub-label">${esc(op.label)}</span></div>`;
    });
    html += '</div>';
    el.settingsFlyout.innerHTML = html;

    Array.from(el.settingsFlyout.querySelectorAll('.sub-item')).forEach((node) => {
      const oi = Number(node.dataset.oi);
      node.onmouseenter = () => {
        if (!S.settingsFlyout) return;
        S.settingsFlyout.focus = oi;
        renderSettingsFlyoutFocusOnly();
      };
      node.onclick = (ev) => {
        ev.stopPropagation();
        if (!S.settingsFlyout) return;
        S.settingsFlyout.focus = oi;
        renderSettingsFlyoutFocusOnly();
        selectSettingsFlyoutOption(oi);
      };
    });
    if (el.settingsFlyout.scrollTop) el.settingsFlyout.scrollTop = 0;
    const fnode = el.settingsFlyout.querySelector('.sub-item.focused');
    if (fnode && fnode.scrollIntoView) fnode.scrollIntoView({ block: 'nearest' });
    positionSettingsFlyout();
  }

  function renderSettingsFlyoutFocusOnly() {
    if (!S.settingsFlyout) return;
    el.settingsFlyout.querySelectorAll('.sub-item').forEach((n) => {
      n.classList.toggle('focused', Number(n.dataset.oi) === S.settingsFlyout.focus);
    });
  }

  async function selectSettingsFlyoutOption(oi) {
    const it = currentSettingsFlyout();
    if (!it) return;
    const op = it.options[oi];
    if (!op) return;
    const idx = settingsFocusables.indexOf(it);
    closeSettingsFlyout();
    if (idx >= 0) S.settingsFocus = idx;
    try { await it.set(op.value); } catch (_) { /* ignore */ }
    if (S.activePanel === 'settings') renderSettings();
  }

  function activateSetting(i) {
    const it = settingsFocusables[i];
    if (!it) return;
    if (it.kind === 'choice') {
      const row = el.settingsList.querySelector(`.set-item[data-fi="${i}"]`);
      openSettingsFlyout(it, row);
    } else if (it.kind === 'cycle') it.set(it.next());
    else if (it.kind === 'action') it.act();
    else if (it.kind === 'slider') { /* 滑块用左右键 */ }
  }

  function adjustSlider(i, delta) {
    const it = settingsFocusables[i];
    if (!it || it.kind !== 'slider') return;
    const cur = it.num();
    const v = clamp(cur + delta * it.step, it.min, it.max);
    if (v === cur) return;
    it.set(v);
    renderSettings();
  }

  async function checkUpdate() {
    toast('正在检查更新...', 1500);
    const r = await mp.app.checkUpdate();
    if (!r || !r.ok) { toast('检查更新失败，请检查网络'); return; }
    const u = r.update;
    if (u && u.version_code > r.versionCode) {
      toast(`发现新版本 v${u.version_name}`, 3000);
      if (u.download_url) mp.app.openExternal(u.download_url);
    } else {
      toast(`当前已是最新版本 v${S.version}`, 2200);
    }
  }

  // ───────────────────────────── 关于本机 ─────────────────────────────
  async function openAbout() {
    closeSettingsFlyout();
    let d;
    try { d = await mp.app.getAbout(); } catch (e) { toast('读取设备信息失败'); return; }
    S.aboutData = d;
    el.aboutList.innerHTML = [
      ['系统版本', d.os], ['硬件型号', d.hardware], ['处理器', d.cpu], ['运行内存', d.ram],
      ['本地 IP', d.ip], ['设备 ID', d.deviceId], ['播放内核', d.player || 'mpv'], ['客户端版本', `v${d.version}（${d.shell ? d.shell : 'Electron ' + d.electron}）`]
    ].map(([k, v]) => `<div class="about-row"><span class="a-label">${esc(k)}</span><span class="a-value">${esc(v)}</span></div>`).join('');
    el.aboutDialog.classList.remove('hidden');
    S.activePanel = 'about';
  }
  function closeAbout() {
    el.aboutDialog.classList.add('hidden');
    if (S.activePanel === 'about') { S.activePanel = 'settings'; el.settingsMenu.classList.remove('hidden'); renderSettings(); }
  }

  // ───────────────────────────── 服务器地址编辑 ─────────────────────────────
  let serverDialogFromAuth = false;
  function openServerDialog(fromAuth) {
    closeSettingsFlyout();
    serverDialogFromAuth = !!fromAuth;
    el.serverInput.value = (S.serverUrls && S.serverUrls.length ? S.serverUrls : [S.serverUrl]).join('\n');
    el.serverLocation.value = '';
    el.serverError.classList.add('hidden');
    el.serverDialog.classList.remove('hidden');
    S.activePanel = 'server';
    setTimeout(() => el.serverInput.focus(), 30);
  }
  function closeServerDialog() {
    el.serverDialog.classList.add('hidden');
    el.serverInput.blur();
    if (S.authVisible && serverDialogFromAuth) { S.activePanel = null; el.authScreen.classList.remove('hidden'); }
    else { S.activePanel = 'settings'; el.settingsMenu.classList.add('on-auth'); el.settingsMenu.classList.remove('hidden'); renderSettings(); }
  }
  async function saveServerDialog() {
    const input = el.serverInput.value.trim();
    const location = el.serverLocation.value.trim();
    if (!input) { el.serverError.textContent = '请输入服务器地址'; el.serverError.classList.remove('hidden'); return; }
    el.serverSave.disabled = true;
    const r = await mp.auth.setServer(input, location);
    el.serverSave.disabled = false;
    if (!r || !r.ok) { el.serverError.textContent = (r && r.error) || '保存失败'; el.serverError.classList.remove('hidden'); return; }
    S.serverUrl = r.serverUrl; S.serverUrls = r.serverUrls;
    el.serverDialog.classList.add('hidden'); el.serverInput.blur();
    S.activePanel = null;
    // 若在认证页上从设置菜单进入服务器地址：保存后回到设置菜单（仍在认证页旁边）
    if (S.authVisible && !serverDialogFromAuth) {
      S.activePanel = 'settings';
      el.settingsMenu.classList.add('on-auth');
      el.settingsMenu.classList.remove('hidden');
      renderSettings();
    }
    toast('服务器已保存，正在重新连接...');
  }

  // ───────────────────────────── M3U 播放列表编辑 ─────────────────────────────
  let m3uDialogFromSettings = false;
  function openM3UDialog(fromSettings) {
    closeSettingsFlyout();
    m3uDialogFromSettings = (typeof fromSettings === 'boolean') ? fromSettings : (S.activePanel === 'settings');
    el.m3uInput.value = S.m3uSource || '';
    el.m3uError.classList.add('hidden');
    el.m3uServerBtn.classList.toggle('hidden', !S.m3uMode);
    el.m3uDialog.classList.remove('hidden');
    S.activePanel = 'm3u';
    // 服务器模式下 S.m3uSource 为空，从配置中取回上次保存的 M3U 源自动填入
    if (!el.m3uInput.value) {
      Promise.resolve(mp.m3u.getSource()).then((src) => {
        if (S.activePanel === 'm3u' && src && !el.m3uInput.value.trim()) el.m3uInput.value = src;
      }).catch(() => {});
    }
    setTimeout(() => { try { el.m3uInput.focus(); el.m3uInput.select(); } catch (_) { /* ignore */ } }, 30);
  }
  function closeM3UDialog() {
    el.m3uDialog.classList.add('hidden');
    try { el.m3uInput.blur(); } catch (_) { /* ignore */ }
    if (m3uDialogFromSettings) {
      S.activePanel = 'settings';
      el.settingsMenu.classList.toggle('on-auth', !!S.authVisible);
      el.settingsMenu.classList.remove('hidden');
      renderSettings();
    } else {
      S.activePanel = null;
    }
  }
  function m3uShowError(msg) {
    el.m3uError.textContent = msg;
    el.m3uError.classList.remove('hidden');
  }
  async function saveM3UDialog() {
    const src = el.m3uInput.value.trim();
    if (!src) { m3uShowError('请输入 M3U 订阅链接，或点击「选择本地文件」'); return; }
    const isUrl = /^https?:\/\//i.test(src);
    const isPath = /^[A-Za-z]:[\\/]/.test(src) || /^\\\\/.test(src) || src.startsWith('/');
    if (!isUrl && !isPath) { m3uShowError('请输入 http(s):// 开头的订阅链接，或本地文件路径'); return; }
    el.m3uOk.disabled = true;
    try {
      const r = await mp.m3u.start(src);
      if (!r || !r.ok) { m3uShowError((r && r.error) || '保存失败'); return; }
      el.m3uDialog.classList.add('hidden');
      try { el.m3uInput.blur(); } catch (_) { /* ignore */ }
      S.activePanel = null;
    } catch (e) {
      m3uShowError(String((e && e.message) || e));
    } finally {
      el.m3uOk.disabled = false;
    }
  }
  async function pickM3UFile() {
    try {
      const r = await mp.m3u.pickFile();
      if (r && r.ok && r.path) { el.m3uError.classList.add('hidden'); el.m3uInput.value = r.path; }
      else if (r && r.error) m3uShowError(r.error);
    } catch (e) { m3uShowError(String((e && e.message) || e)); }
  }
  async function switchToServerMode() {
    el.m3uDialog.classList.add('hidden');
    try { el.m3uInput.blur(); } catch (_) { /* ignore */ }
    S.activePanel = null;
    try { await mp.m3u.clear(); } catch (_) { /* ignore */ }
  }

  // ───────────────────────────── 退出确认 ─────────────────────────────
  function openExitDialog() {
    if (S.authVisible) return;
    closeSettingsFlyout();
    closeAllPanels();
    S.activePanel = 'exit'; S.exitFocus = 0;
    el.exitDialog.classList.remove('hidden');
    renderExitFocus();
  }
  function closeExitDialog() {
    el.exitDialog.classList.add('hidden');
    if (S.activePanel === 'exit') S.activePanel = null;
  }
  function renderExitFocus() {
    el.exitDialog.querySelectorAll('.exit-btn').forEach((b, i) => b.classList.toggle('focused', i === S.exitFocus));
  }
  function activateExit() {
    if (S.exitFocus === 1) { reportHistory(); mp.win.quit(); }
    else closeExitDialog();
  }

  // ───────────────────────────── 面板统一关闭 ─────────────────────────────
  function closeAllPanels() {
    closeZapping(); closeEpg(); closeSettings(); closeLineMenu(); closeTrackMenu();
    el.aboutDialog.classList.add('hidden'); el.exitDialog.classList.add('hidden');
    el.serverDialog.classList.add('hidden');
    if (el.m3uDialog) el.m3uDialog.classList.add('hidden');
    S.activePanel = null;
  }

  // ───────────────────────────── 公告字幕 ─────────────────────────────
  function maybeTriggerMarquee() {
    if (S.announcement && !S.marqueeRunning && !S.authVisible) triggerMarquee();
  }

  function triggerMarquee() {
    if (!S.announcement || S.authVisible) return;
    clearTimeout(S.marqueeHideTimer); clearTimeout(S.marqueeTimer);
    const bar = el.announcementBar, txt = el.announcementText;
    txt.textContent = S.announcement;
    bar.classList.remove('hidden');
    const ww = window.innerWidth || 1280;
    const tw = Math.max(txt.scrollWidth || 300, 200);
    const speed = 30; // px/s
    const duration = Math.max(25, (ww + tw) / speed);
    txt.style.setProperty('--start-x', `${ww}px`);
    txt.style.setProperty('--end-x', `${-tw}px`);
    txt.style.animation = 'none'; void txt.offsetWidth;
    txt.style.animation = `marquee ${duration}s linear forwards`;
    S.marqueeRunning = true;
    S.marqueeHideTimer = setTimeout(() => {
      bar.classList.add('hidden');
      S.marqueeRunning = false;
      if (S.announcement && S.announcementInterval > 0) {
        clearTimeout(S.marqueeTimer);
        S.marqueeTimer = setTimeout(() => { if (!S.authVisible) triggerMarquee(); }, S.announcementInterval * 60 * 1000);
      }
    }, duration * 1000);
  }

  // ───────────────────────────── 时间浮层 / 全局进度条 ─────────────────────────────
  function updateTimeOverlay() {
    const mode = S.prefs.time_show_mode || 0;
    if (mode === 0) { el.timeOverlay.classList.add('hidden'); return; }
    const now = new Date();
    const m = now.getMinutes(), s = now.getSeconds();
    let visible = false, text = '';
    if (mode === 1) { visible = true; text = `${String(now.getHours()).padStart(2, '0')}:${String(m).padStart(2, '0')}`; }
    else if (mode === 2) { visible = (m === 59 && s >= 30) || (m === 0 && s <= 30) || S.osdVisible; text = `${String(now.getHours()).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`; }
    else if (mode === 3) { visible = (m === 29 && s >= 30) || (m === 30 && s <= 30) || S.osdVisible; text = `${String(now.getHours()).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`; }
    if (!visible) { el.timeOverlay.classList.add('hidden'); return; }
    const weeks = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    el.timeDate.textContent = `${String(now.getMonth() + 1).padStart(2, '0')}/${String(now.getDate()).padStart(2, '0')} ${weeks[now.getDay()]}`;
    el.timeClock.textContent = text;
    el.timeOverlay.classList.remove('hidden');
  }

  function updateGlobalProgress() {
    const mode = S.prefs.global_progress_bar || 0;
    if (mode === 0 || S.authVisible || !S.mainStarted || S.osdVisible) { el.globalProgress.classList.add('hidden'); return; }
    el.globalProgress.classList.remove('hidden');
    el.globalProgress.classList.toggle('gp-top', mode === 1);
    el.globalProgress.classList.toggle('gp-bottom', mode === 2);
    el.globalProgressFill.style.width = `${currentPercent().toFixed(1)}%`;
  }

  function startTicker() {
    if (S.tickTimer) clearInterval(S.tickTimer);
    S.tickTimer = setInterval(() => {
      updateTimeOverlay();
      if (!S.authVisible && S.mainStarted) {
        if (S.osdVisible) {
          if (!S.isVod) updateOsdProgress();
          if (!S.paused) { /* noop */ }
        }
        updateGlobalProgress();
        // 每 60 秒刷新一次当前频道 EPG
        const now = Date.now();
        if (now - (S.lastEpgRefresh || 0) > 60000) {
          S.lastEpgRefresh = now;
          const ch = currentChannel();
          if (ch && S.isVod === false) {
            S.epgCache.delete(ch.name); // 允许刷新
            loadEpgForChannel(ch, true);
          }
        }
      }
    }, 1000);
  }

  // 迷你小窗 UI 状态（与宿主 pip:state 事件 + invoke 返回值双保险同步）
  function setPipUi(on) {
    S.pipMode = !!on;
    document.body.classList.toggle('is-pip', S.pipMode);
    if (el.pipExit) el.pipExit.classList.toggle('hidden', !S.pipMode);
    if (S.pipMode) { closeAllPanels(); hideOsd(); }
    if (S.activePanel === 'settings') renderSettings();
  }
  function enterPipMode() {
    return mp.win.enterPip().then((on) => { setPipUi(!!on); return !!on; }).catch(() => false);
  }
  function exitPipMode() {
    return mp.win.exitPip().then((still) => { if (!still) setPipUi(false); return !still; }).catch(() => false);
  }

  // 切换全屏：除了等宿主发 window:fullscreen 事件，也直接用返回值同步 body.is-fullscreen 类，双保险。
  function toggleFullscreenState() {
    return mp.win.toggleFullscreen().then((fs) => {
      document.body.classList.toggle('is-fullscreen', !!fs);
      return !!fs;
    }).catch(() => false);
  }

  // ───────────────────────────── 鼠标 ─────────────────────────────
  function bindUiEvents() {
    // 记录最近一次鼠标位置：设置菜单打开时跟随鼠标位置弹出（键盘/程序呼出时也有落点）
    window.addEventListener('mousemove', (e) => { S.mouseX = e.clientX; S.mouseY = e.clientY; }, { passive: true });
    window.addEventListener('resize', () => { if (S.activePanel === 'settings') positionSettingsMenu(); });

    // 鼠标右键：设置菜单（阻止默认右键菜单），在光标处弹出
    window.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      // 未连上服务器（认证页）时也允许打开设置菜单；服务器编辑对话框打开时不切换
      if (S.activePanel === 'server') return;
      if (S.pipMode) { toast('迷你小窗：点击右下角“退出小窗”或按 Esc 恢复窗口', 2400); return; }
      toggleSettings(e.clientX, e.clientY);
    });

    // 设置选项浮层：鼠标移入浮层保持展开，离开浮层或设置面板 220ms 后自动收起（留出横向移过去的路径时间）
    if (el.settingsFlyout) {
      el.settingsFlyout.addEventListener('mouseenter', () => { clearTimeout(S.settingsFlyoutCloseTimer); });
      el.settingsFlyout.addEventListener('mouseleave', () => { scheduleSettingsFlyoutClose(); });
    }
    el.settingsMenu.addEventListener('mouseenter', () => { clearTimeout(S.settingsFlyoutCloseTimer); });
    el.settingsMenu.addEventListener('mouseleave', () => { scheduleSettingsFlyoutClose(); });

    // 迷你小窗的“退出小窗”按钮
    if (el.pipExit) {
      el.pipExit.addEventListener('click', (e) => { e.stopPropagation(); exitPipMode(); });
    }

    // 左键单击视频区域：显示 OSD / VOD 暂停·播放
    el.videoLayer.addEventListener('click', (e) => {
      if (S.authVisible || S.pipMode) return;
      // 纯鼠标：点面板外的视频区域收起当前面板/菜单
      if (S.activePanel) { closeAllPanels(); return; }
      if (isSeekable() && S.osdVisible) { toggleVodPlay(); return; }
      if (S.osdVisible && !isSeekable()) { showOsd(); return; }
      showOsd();
    });
    el.videoLayer.addEventListener('dblclick', (e) => {
      if (S.authVisible || S.activePanel) return;
      if (S.pipMode) { exitPipMode(); return; } // 小窗里双击画面 = 退出小窗
      toggleFullscreenState();
    });

    // OSD 按钮
    el.btnVodPlay.addEventListener('click', (e) => { e.stopPropagation(); toggleVodPlay(); });
    if (el.osdLineInfo) {
      el.osdLineInfo.style.cursor = 'pointer';
      el.osdLineInfo.title = '点击切换线路';
      el.osdLineInfo.addEventListener('click', (e) => { e.stopPropagation(); if (S.authVisible) return; openLineMenu(); });
    }
    el.btnAudio.addEventListener('click', (e) => { e.stopPropagation(); openTrackMenu('audio'); });
    el.btnSubtitle.addEventListener('click', (e) => { e.stopPropagation(); openTrackMenu('subtitle'); });
    el.vodSeek.addEventListener('input', () => {
      if (!isSeekable() || !S.vodDur) return;
      S.vodSeeking = true;
      const t = (Number(el.vodSeek.value) / 1000) * S.vodDur;
      el.vodCur.textContent = formatHMS(t);
      restartOsdTimer();
    });
    el.vodSeek.addEventListener('change', () => {
      if (!isSeekable() || !S.vodDur) return;
      const t = (Number(el.vodSeek.value) / 1000) * S.vodDur;
      S.vodSeeking = false;
      seekTo(t);
      restartOsdTimer();
    });

    // 认证页（未连上服务器）上打开设置菜单时：点设置面板外的区域收起菜单
    if (el.authScreen) {
      el.authScreen.addEventListener('click', (e) => {
        if (S.activePanel === 'settings' && !(e.target.closest && e.target.closest('#settingsMenu'))) closeSettings();
      }, true);
    }

    // 认证页按钮
    el.authDirectBtn.addEventListener('click', () => openServerDialog(true));
    if (el.authM3uBtn) el.authM3uBtn.addEventListener('click', () => openM3UDialog(false));
    el.authRetryBtn.addEventListener('click', async () => {
      if (S.authState && S.authState.type === 'pending') { toast('正在查询审批状态...', 1500); }
      else {
        // 立即给出可见反馈：状态文字马上变成“正在重新连接...”，并弹 toast
        el.authStatus.textContent = '正在重新连接服务器...';
        el.authSpinner.classList.remove('hidden');
        toast('正在重新连接服务器...', 1500);
      }
      try { await mp.auth.restart(); } catch (e) { log('auth restart failed', e); toast('重试失败，请检查服务器地址', 2200); }
    });
    el.authQrUrl.addEventListener('click', () => { if (S.qr.url) mp.app.openExternal(S.qr.url); });

    // 退出对话框
    el.exitDialog.querySelectorAll('.exit-btn').forEach((b, i) => {
      b.addEventListener('mouseenter', () => { S.exitFocus = i; renderExitFocus(); });
      b.addEventListener('click', (e) => { e.stopPropagation(); S.exitFocus = i; activateExit(); });
    });
    el.exitDialog.addEventListener('click', (e) => { if (e.target === el.exitDialog) closeExitDialog(); });
    // 关于
    el.aboutDialog.addEventListener('click', (e) => { if (e.target === el.aboutDialog) closeAbout(); });
    // 线路/音轨点击回到面板（阻止事件冒泡）
    el.lineMenu.addEventListener('click', (e) => { if (e.target === el.lineMenu) closeLineMenu(); });
    el.trackMenu.addEventListener('click', (e) => { if (e.target === el.trackMenu) closeTrackMenu(); });

    // M3U 播放列表对话框
    if (el.m3uDialog) {
      el.m3uCancel.addEventListener('click', closeM3UDialog);
      el.m3uOk.addEventListener('click', saveM3UDialog);
      el.m3uPick.addEventListener('click', pickM3UFile);
      el.m3uServerBtn.addEventListener('click', switchToServerMode);
      el.m3uInput.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Escape') closeM3UDialog();
        else if (e.key === 'Enter') { e.preventDefault(); saveM3UDialog(); }
      });
      el.m3uDialog.addEventListener('click', (e) => { if (e.target === el.m3uDialog) closeM3UDialog(); });
    }

    // 服务器对话框
    el.serverCancel.addEventListener('click', closeServerDialog);
    el.serverSave.addEventListener('click', saveServerDialog);
    el.serverInput.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Escape') closeServerDialog(); });
    el.serverLocation.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Escape') closeServerDialog(); if (e.key === 'Enter') { e.preventDefault(); saveServerDialog(); } });

    // ── 纯鼠标：屏幕左右边缘热区呼出频道列表 / 节目单（全屏同样生效） ──
    // 需要鼠标在边缘停留 EDGE_HOVER_MS 才弹出，滑过不会触发；面板刚收起后有一小段冷却
    const edgeCanOpen = () => !S.authVisible && S.mainStarted && !S.pipMode;
    const edgeCooling = () => (Date.now() - (S.panelClosedAt || 0)) < EDGE_REOPEN_COOLDOWN_MS;
    const cancelEdgeTimer = () => { if (S.edgeTimer) { clearTimeout(S.edgeTimer); S.edgeTimer = null; } };
    const armEdge = (zoneEl, canOpen, openFn) => {
      if (!zoneEl) return;
      zoneEl.addEventListener('mouseenter', () => {
        if (!edgeCanOpen() || !canOpen()) return;
        cancelEdgeTimer();
        S.edgeTimer = setTimeout(() => {
          S.edgeTimer = null;
          if (!edgeCanOpen() || !canOpen() || edgeCooling()) return;
          openFn();
        }, EDGE_HOVER_MS);
      });
      zoneEl.addEventListener('mouseleave', cancelEdgeTimer);
      // 热区变宽后会遮住画面的一部分，点击行为与画面区域保持一致
      zoneEl.addEventListener('click', (e) => {
        if (S.authVisible || S.pipMode) return;
        if (S.activePanel) { closeAllPanels(); return; }
        if (isSeekable() && S.osdVisible) { toggleVodPlay(); return; }
        showOsd();
      });
      zoneEl.addEventListener('dblclick', (e) => {
        if (S.authVisible || S.activePanel || S.pipMode) return;
        toggleFullscreenState();
      });
    };
    armEdge(el.edgeLeft,
      // 没有面板，或当前开着节目单 → 换成频道列表；设置/线路等菜单不打扰
      () => S.activePanel !== 'zapping' && (!S.activePanel || S.activePanel === 'epg'),
      () => { S.panelClosedAt = 0; openZapping(false); });
    armEdge(el.edgeRight,
      () => S.activePanel !== 'epg' && (!S.activePanel || S.activePanel === 'zapping'),
      () => { S.panelClosedAt = 0; openEpg(); });
    // 面板打开后取消未触发的边缘计时（例如用键盘/按钮呼出面板）
    const cancelEdgeOnOpen = () => cancelEdgeTimer();
    if (el.zappingMenu) el.zappingMenu.addEventListener('mouseenter', cancelEdgeOnOpen);
    if (el.epgMenu) el.epgMenu.addEventListener('mouseenter', cancelEdgeOnOpen);
    // 鼠标移入面板：取消键盘模式的自动收起；鼠标离开面板：2 秒后自动收起
    const armMouseAutoHide = (panelEl, panelName, closeFn) => {
      panelEl.addEventListener('mouseenter', () => { if (S.activePanel === panelName) clearTimeout(S.panelHideTimer); });
      panelEl.addEventListener('mouseleave', () => {
        if (S.activePanel !== panelName) return;
        clearTimeout(S.panelHideTimer);
        S.panelHideTimer = setTimeout(() => { if (S.activePanel === panelName) closeFn(); }, PANEL_MOUSE_HIDE_MS);
      });
    };
    armMouseAutoHide(el.zappingMenu, 'zapping', closeZapping);
    armMouseAutoHide(el.epgMenu, 'epg', closeEpg);

    // OSD 信息栏里的「频道」「节目单」按钮（纯鼠标呼出入口）
    if (el.btnOsdChannels) el.btnOsdChannels.addEventListener('click', (e) => {
      e.stopPropagation();
      if (S.authVisible || S.pipMode) return;
      if (S.activePanel === 'zapping') closeZapping(); else openZapping(false);
    });
    if (el.btnOsdEpg) el.btnOsdEpg.addEventListener('click', (e) => {
      e.stopPropagation();
      if (S.authVisible || S.pipMode) return;
      if (S.activePanel === 'epg') closeEpg(); else openEpg();
    });
    if (el.btnOsdLive) el.btnOsdLive.addEventListener('click', (e) => {
      e.stopPropagation();
      if (S.authVisible) return;
      returnToLive();
    });

    // 鼠标滚轮：直播时换台（上=上一台，下=下一台）；回看/点播时快退/快进 10 秒；面板打开时交给列表自己滚
    window.addEventListener('wheel', onWheel, { passive: false });

    window.addEventListener('resize', () => { applyScale(); });
    window.addEventListener('beforeunload', () => { reportHistory(); });

    // 键盘
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
  }

  // ───────────────────────────── 鼠标滚轮 ─────────────────────────────
  function onWheel(e) {
    if (S.authVisible || !S.mainStarted || S.pipMode) return;
    if (S.activePanel) return; // 面板打开时不抢，交给列表自身滚动
    const dy = Number(e.deltaY) || 0;
    if (!dy) return;
    S.wheelAccum += dy;
    clearTimeout(S.wheelTimer);
    S.wheelTimer = setTimeout(() => { S.wheelAccum = 0; }, 320);
    if (Math.abs(S.wheelAccum) < WHEEL_STEP) return;
    const dir = S.wheelAccum > 0 ? 1 : -1; // 1 = 向下滚
    S.wheelAccum -= dir * WHEEL_STEP;
    e.preventDefault();
    // 滚轮始终只负责换频道（向下滚=下一台，向上滚=上一台），直播和回看下都不拖动进度
    switchChannel(dir);
    if (!S.osdVisible) showOsd(); else { updateOsdBase(); updateOsdEpg(); }
  }

  // ───────────────────────────── 键盘事件 ─────────────────────────────
  function onKeyDown(e) {
    const key = e.key;

    if (key === 'F11') { e.preventDefault(); if (!e.repeat) toggleFullscreenState(); return; }
    // 认证页（未连上服务器）默认不响应播放器快捷键，但设置菜单/服务器地址对话框打开时照常可用
    if (S.authVisible && !(S.activePanel === 'settings' || S.activePanel === 'server' || S.activePanel === 'about' || S.activePanel === 'm3u')) return;
    // 迷你小窗：Esc/退格 退出小窗恢复原窗口；F10 切换小窗
    if (S.pipMode) {
      if (key === 'Escape' || key === 'Backspace') { e.preventDefault(); if (!e.repeat) exitPipMode(); }
      return;
    }

    // M3U 播放列表对话框中：只处理 Esc；输入框内 Enter/Esc 由输入框自身处理
    if (S.activePanel === 'm3u') {
      if (key === 'Escape') { e.preventDefault(); closeM3UDialog(); }
      return;
    }
    // 正在服务器对话框中：只处理 Esc；如果焦点在文本框内让原生输入正常工作
    if (S.activePanel === 'server') {
      if (key === 'Escape') { e.preventDefault(); closeServerDialog(); }
      return;
    }
    if (S.activePanel === 'exit') {
      if (key === 'ArrowLeft' || key === 'ArrowRight') { e.preventDefault(); S.exitFocus = 1 - S.exitFocus; renderExitFocus(); }
      else if (key === 'Enter' || key === ' ') { e.preventDefault(); if (!e.repeat) activateExit(); }
      else if (key === 'Escape' || key === 'Backspace') { e.preventDefault(); closeExitDialog(); }
      return;
    }
    if (S.activePanel === 'about') {
      if (['Enter', 'Escape', 'Backspace', 'ArrowLeft'].includes(key)) { e.preventDefault(); closeAbout(); }
      return;
    }
    if (S.activePanel === 'line') {
      const lines = currentChannel() ? getLines(currentChannel()) : [];
      if (key === 'ArrowUp' || key === 'ArrowDown') { e.preventDefault(); const d = key === 'ArrowUp' ? -1 : 1; S.lineFocus = clamp(S.lineFocus + d, 0, Math.max(0, lines.length - 1)); renderLineMenu(); }
      else if (key === 'Enter' || key === ' ') { e.preventDefault(); if (!e.repeat) selectLine(S.lineFocus); }
      else if (['Escape', 'Backspace', 'ArrowLeft', 'ArrowRight'].includes(key)) { e.preventDefault(); closeLineMenu(); }
      return;
    }
    if (S.activePanel === 'track') {
      const items = S.trackItems || [];
      if (key === 'ArrowUp' || key === 'ArrowDown') { e.preventDefault(); const d = key === 'ArrowUp' ? -1 : 1; S.trackFocus = clamp(S.trackFocus + d, 0, Math.max(0, items.length - 1)); renderTrackMenu(); }
      else if (key === 'Enter' || key === ' ') { e.preventDefault(); if (!e.repeat) selectTrack(S.trackFocus); }
      else if (['Escape', 'Backspace', 'ArrowLeft', 'ArrowRight'].includes(key)) { e.preventDefault(); closeTrackMenu(); }
      return;
    }
    if (S.activePanel === 'settings') {
      const ae = document.activeElement;
      if (ae && ae.tagName === 'INPUT' && ae.type === 'range') return; // 让滑块原生响应左右键
      // 侧边选项浮层打开时：↑↓ 选、Enter/Space 确认、←/Esc 返回主列表
      if (S.settingsFlyout) {
        const fIt = currentSettingsFlyout();
        if (!fIt) { closeSettingsFlyout(); return; }
        const nOpt = fIt.options.length;
        if (key === 'ArrowUp' || key === 'ArrowDown') {
          e.preventDefault();
          const d = key === 'ArrowUp' ? -1 : 1;
          S.settingsFlyout.focus = (S.settingsFlyout.focus + d + nOpt) % nOpt;
          renderSettingsFlyoutFocusOnly();
          const node = el.settingsFlyout.querySelector('.sub-item.focused');
          if (node && node.scrollIntoView) node.scrollIntoView({ block: 'nearest' });
        } else if (key === 'Enter' || key === ' ') {
          e.preventDefault();
          if (!e.repeat) selectSettingsFlyoutOption(S.settingsFlyout.focus);
        } else if (key === 'ArrowLeft' || key === 'Escape' || key === 'Backspace') {
          e.preventDefault(); closeSettingsFlyout();
        } else if (key === 'ArrowRight') {
          e.preventDefault(); // 已在最下一级，→ 不再深入
        }
        return;
      }
      const n = settingsFocusables.length;
      if (key === 'ArrowUp' || key === 'ArrowDown') {
        e.preventDefault();
        const d = key === 'ArrowUp' ? -1 : 1;
        S.settingsFocus = (S.settingsFocus + d + n) % n;
        renderSettingsFocusOnly();
        const node = el.settingsList.querySelector('.set-item.focused');
        if (node && node.scrollIntoView) node.scrollIntoView({ block: 'nearest' });
      } else if (key === 'ArrowLeft') {
        e.preventDefault();
        const it = settingsFocusables[S.settingsFocus];
        if (it && it.kind === 'slider') adjustSlider(S.settingsFocus, -1); else closeSettings();
      } else if (key === 'ArrowRight') {
        e.preventDefault();
        const it = settingsFocusables[S.settingsFocus];
        if (it && it.kind === 'slider') adjustSlider(S.settingsFocus, 1);
        else if (it && it.kind === 'choice') {
          const row = el.settingsList.querySelector(`.set-item[data-fi="${S.settingsFocus}"]`);
          openSettingsFlyout(it, row);
        }
      } else if (key === 'Enter' || key === ' ') {
        e.preventDefault();
        if (!e.repeat) activateSetting(S.settingsFocus);
      } else if (key === 'Escape' || key === 'Backspace') {
        e.preventDefault(); closeSettings();
      }
      return;
    }
    if (S.activePanel === 'epg') {
      const n = (S.epgList || []).length;
      if (key === 'ArrowUp' || key === 'ArrowDown') {
        e.preventDefault();
        if (n) { S.epgFocus = clamp(S.epgFocus + (key === 'ArrowUp' ? -1 : 1), 0, n - 1); renderEpgFocusOnly(); scrollEpgFocusIntoView(); }
      } else if (key === 'Enter' || key === ' ') {
        e.preventDefault(); if (!e.repeat) selectEpgProgram(S.epgFocus);
      } else if (key === 'ArrowRight') {
        // 节目单显示在屏幕右侧：按 → 才是退出
        e.preventDefault(); closeEpg();
      } else if (key === 'ArrowLeft') {
        // 节目单在最右侧，按 ← 不退出（无动作）
        e.preventDefault();
      } else if (key === 'Escape' || key === 'Backspace') {
        e.preventDefault(); closeEpg();
      }
      return;
    }
    if (S.activePanel === 'zapping') {
      resetZapHideTimer();
      const nG = S.groups.length, nC = S.filtered.length;
      if (key === 'ArrowUp' || key === 'ArrowDown') {
        e.preventDefault();
        const d = key === 'ArrowUp' ? -1 : 1;
        if (S.zFocus === 'groups') {
          S.zGroupIndex = clamp(S.zGroupIndex + d, 0, nG - 1);
          renderGroupList(); scrollGroupIntoView(); scheduleGroupApply();
        } else {
          if (!nC) return;
          S.zChannelIndex = clamp(S.zChannelIndex + d, 0, nC - 1);
          renderChannelListFocusOnly(); scrollChannelIntoView();
        }
      } else if (key === 'ArrowLeft') {
        e.preventDefault();
        if (S.zFocus === 'channels') {
          S.zFocus = 'groups';
          S.zGroupIndex = Math.max(0, S.groups.findIndex(g => g.id === S.currentGroupId));
          renderZapping(); scrollGroupIntoView();
        } else {
          // 在分组列表中再按左键：收起频道列表
          closeZapping();
        }
      } else if (key === 'ArrowRight') {
        e.preventDefault();
        if (S.zFocus === 'groups') {
          applyGroupFocus(); S.zFocus = 'channels';
          const ci = S.filtered.findIndex(c => c.id === S.currentChannelId);
          S.zChannelIndex = ci >= 0 ? ci : S.zChannelIndex;
          renderZapping(); scrollChannelIntoView();
        }
        // 焦点在频道列（最右一级）时 → 不允许再深入：无动作
      } else if (key === 'Enter' || key === ' ') {
        e.preventDefault(); if (e.repeat) return;
        if (S.zFocus === 'groups') {
          applyGroupFocus(); S.zFocus = 'channels';
          const ci = S.filtered.findIndex(c => c.id === S.currentChannelId);
          S.zChannelIndex = ci >= 0 ? ci : 0;
          renderZapping(); scrollChannelIntoView();
        } else {
          const ch = S.filtered[S.zChannelIndex];
          if (ch) { closeZapping(); playChannel(S.channels.indexOf(ch)); }
        }
      } else if (key === 'Escape' || key === 'Backspace') {
        e.preventDefault(); closeZapping();
      }
      return;
    }

    // ── 无面板（精简键位：空格=信息栏 · ↑↓=换台 · ←=节目单(再按退出) · →=频道列表(在分组列表中再按←收起)）──
    switch (key) {
      case 'ArrowUp':
        e.preventDefault(); if (!e.repeat) switchChannel(S.prefs.reverse_channel_keys ? 1 : -1); break;
      case 'ArrowDown':
        e.preventDefault(); if (!e.repeat) switchChannel(S.prefs.reverse_channel_keys ? -1 : 1); break;
      case 'ArrowLeft':
        e.preventDefault();
        if (isSeekable() && S.osdVisible) { if (!S.seekHold) startSeek(-1); }
        else if (!e.repeat) openEpg();
        break;
      case 'ArrowRight':
        e.preventDefault();
        if (isSeekable() && S.osdVisible) { if (!S.seekHold) startSeek(1); }
        else if (!e.repeat) openZapping(true, true);
        break;
      case ' ':
        if (e.repeat) break;
        e.preventDefault(); togglePlayStop(); break;
      case 'Enter':
        if (e.repeat) break;
        e.preventDefault(); pressOkShort(); break;
      case 'Escape': case 'Backspace':
        e.preventDefault(); if (!e.repeat) handleBack(); break;
      default:
        // 数字键换台：直接输入频道号（1.5 秒内连续输入组成多位数，例如 12 → 频道 012）
        if (/^[0-9]$/.test(key)) {
          e.preventDefault();
          if (!e.repeat) handleDigit(key);
        }
        break;
    }
  }

  function onKeyUp(e) {
    const key = e.key;
    if (key === 'ArrowLeft' || key === 'ArrowRight') stopSeek();
  }

  // 回车键（无面板时）：显示信息栏
  function pressOkShort() {
    if (S.authVisible || S.activePanel) return;
    showOsd();
  }

  // 空格键（无面板时）：播放 / 停止
  function togglePlayStop() {
    if (S.authVisible || S.activePanel) return;
    const ch = currentChannel();
    if (!ch) return;
    if (!S.stopped) {
      // 停止播放：停掉 mpv 并显示占位画面
      S.stopped = true;
      S.playGen++;
      clearTimeout(S.connectTimer);
      clearTimeout(S.autoSkipTimer);
      engine.stop();
      hideBuffering();
      el.videoPlaceholder.classList.add('show');
      S.osdInfoText = '已停止播放（按空格键继续播放）';
      showOsd();
      log('stop playback');
    } else {
      // 继续播放：重新起播当前频道（回看状态则继续回看）
      S.stopped = false;
      S.osdInfoText = S.catchup ? `回看: ${S.catchup.title}` : '连接中...';
      showOsd();
      playCurrentLine();
    }
  }

  function handleBack() {
    if (S.osdVisible) { hideOsd(); return; }
    if (document.body.classList.contains('is-fullscreen')) { toggleFullscreenState(); return; }
  }

  function handleDigit(d) {
    if (S.channelInputBuf.length >= 5) S.channelInputBuf = '';
    S.channelInputBuf += d;
    el.channelInputText.textContent = S.channelInputBuf;
    el.channelInput.classList.remove('hidden');
    clearTimeout(S.channelInputTimer);
    S.channelInputTimer = setTimeout(submitChannelInput, 1500);
  }

  function submitChannelInput() {
    el.channelInput.classList.add('hidden');
    const num = parseInt(S.channelInputBuf, 10);
    S.channelInputBuf = '';
    if (num > 0 && S.channels.length) {
      const idx = S.channels.findIndex((c, i) => (c.globalIndex != null ? c.globalIndex : i) + 1 === num);
      if (idx >= 0) { S.currentLineIndex = 0; playChannel(idx); }
      else { toast(`未找到频道: ${num}`); if (currentChannel()) showOsd(); }
    }
  }

  // ───────────────────────────── 偏好应用 ─────────────────────────────
  function applyPrefs() {
    applyScale();
    applyBrightness();
    engine.setVolume(S.prefs.volume == null ? 100 : S.prefs.volume);
    updateGlobalProgress();
    updateTimeOverlay();
  }

  // 画面亮度 / 画面比例 / 音量 均由 mpv 原生属性实现（见 main.js）
  function applyBrightness() {
    engine.setBrightness(clamp(Number(S.prefs.brightness ?? 100), 10, 100));
  }

  function applyScale() {
    engine.setScaleMode(S.prefs.scale_mode || 0);
  }

  // 暴露给自动化测试
  window.__MP = { S, engine, playChannel, openSettings, closeSettings, openZapping, closeZapping, openEpg, showOsd, hideOsd, api, triggerMarquee, el, parseM3UText, openM3UDialog, closeM3UDialog, saveM3UDialog, parseXmltv, findM3uPrograms, buildM3uCatchupUrls };

  boot().catch((e) => { console.error('boot failed', e); try { el.authStatus.textContent = '初始化失败: ' + (e && e.message || e); } catch (_) { /* ignore */ } });
})();