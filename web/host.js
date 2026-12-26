'use strict';
/**
 * Go 外壳（Win32 + WebView2）页面侧宿主脚本：
 *  - 用 chrome.webview.postMessage 与 Go 主进程通信（invoke / 事件 / 宿主→页面调用）
 *  - 在页面内实现 window.mp（与 Electron 版 preload.js 暴露的 API 完全一致）
 *  - 认证 / 心跳 / 频道配置 / 偏好 / 频道记忆 / API 调用等业务逻辑由 Electron 版的 main.js 移植而来
 */
(function () {
  const WV = window.chrome && window.chrome.webview;
  const listeners = {};
  const pending = new Map();
  let seq = 1;

  function post(obj) {
    if (WV && WV.postMessage) WV.postMessage(JSON.stringify(obj));
    else if (window.__hostPost) window.__hostPost(JSON.stringify(obj));
  }

  function invoke(name, ...args) {
    return new Promise((res, rej) => {
      const id = seq++;
      pending.set(id, { res, rej });
      post({ t: 'invoke', id, name, args });
    });
  }

  function emitLocal(channel, payload) {
    (listeners[channel] || []).forEach(cb => { try { cb(payload); } catch (e) { console.error('[host] listener error', e); } });
  }

  const rpcHandlers = {};

  window.__hostEmit = function (str) {
    let m;
    try { m = typeof str === 'string' ? JSON.parse(str) : str; } catch (_) { return; }
    if (!m || !m.t) return;
    if (m.t === 'reply') {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      if (m.ok) p.res(m.result); else p.rej(new Error(m.error || '宿主错误'));
      return;
    }
    if (m.t === 'event') { emitLocal(m.channel, m.payload); return; }
    if (m.t === 'call') {
      const h = rpcHandlers[m.name];
      Promise.resolve()
        .then(() => (h ? h.apply(null, m.args || []) : Promise.reject(new Error('unknown call: ' + m.name))))
        .then(result => post({ t: 'callReply', id: m.id, ok: true, result }),
              err => post({ t: 'callReply', id: m.id, ok: false, error: String((err && err.message) || err) }));
    }
  };
  if (WV && WV.addEventListener) WV.addEventListener('message', (e) => window.__hostEmit(e.data));

  // ───────────────────────────── 配置（对应 Electron main.js 的 config.json） ─────────────────────────────

  const DEFAULT_SERVER_URL = 'http://0.0.0.0:9527';
  const APP_VERSION_CODE = 10016;
  const DEFAULT_PREFS = {
    show_channel_logo: true,
    auto_start: false,
    reverse_channel_keys: false,
    scale_mode: 0,
    decoder_mode: 0,
    player_core: 0,
    audio_passthrough: false,
    time_show_mode: 0,
    global_progress_bar: 0,
    network_cache_ms: 0,
    enable_log: false,
    volume: 100,
    brightness: 100
  };

  function uuid() {
    try { if (window.crypto && crypto.randomUUID) return crypto.randomUUID(); } catch (_) { /* ignore */ }
    const b = new Uint8Array(16);
    try { crypto.getRandomValues(b); } catch (_) { for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256); }
    b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
    const h = Array.from(b).map(x => x.toString(16).padStart(2, '0')).join('');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }

  function defaultConfig() {
    return {
      serverUrl: DEFAULT_SERVER_URL,
      serverUrls: [],
      accessToken: '',
      clientId: 0,
      clientStatus: '',
      deviceId: uuid(),
      deviceLocation: '',
      serverName: '',
      planName: '',
      expiresAt: '',
      prefs: { ...DEFAULT_PREFS },
      channelMemory: {},
      lastChannelId: -1,
      lastGroupId: -1,
      m3uSource: '',
      m3uActive: false
    };
  }

  let config = null;
  let sys = { hostname: 'Windows PC', osName: 'Windows 10', osRelease: '', platform: 'win32' };
  let saveTimer = null;

  function saveConfig(immediate = false) {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    const doWrite = () => {
      invoke('config:save', config).catch(e => console.error('[config] save failed', e));
    };
    if (immediate) doWrite();
    else saveTimer = setTimeout(doWrite, 300);
  }

  // ───────────────────────────── 工具函数 ─────────────────────────────

  function formatUrl(url) {
    let clean = String(url || '').trim().replace(/\/+$/, '');
    if (clean && !/^https?:\/\//i.test(clean)) clean = 'http://' + clean;
    return clean;
  }

  function decodeMaybeBase64(input) {
    try {
      const s = String(input || '').trim();
      if (!s || !/^[A-Za-z0-9+/=_-]+$/.test(s)) return null;
      const decoded = atob(s.replace(/-/g, '+').replace(/_/g, '/')).trim();
      if (/^https?:\/\//i.test(decoded)) return decoded;
    } catch (_) { /* ignore */ }
    return null;
  }

  function isValidHttpUrl(url) {
    try {
      const u = new URL(url);
      return (u.protocol === 'http:' || u.protocol === 'https:') && !!u.hostname;
    } catch (_) { return false; }
  }

  function parseMultipleUrls(input) {
    const parts = String(input || '')
      .split(/[\n,;]+/).flatMap(s => s.split(/\s+/))
      .map(s => s.trim()).filter(Boolean);
    const valid = [];
    for (const item of parts) {
      const candidates = [];
      const dec = decodeMaybeBase64(item);
      if (dec) candidates.push(dec);
      candidates.push(item);
      for (const c of candidates) {
        const n = formatUrl(c);
        if (isValidHttpUrl(n)) {
          if (!valid.includes(n)) valid.push(n);
          break;
        }
      }
    }
    return valid;
  }

  function deviceInfo() {
    const hostname = sys.hostname || 'Windows PC';
    return {
      name: hostname,
      device_id: config.deviceId,
      device_model: /windows/i.test(hostname) ? hostname : `Windows PC (${hostname})`,
      device_os: sys.osName || 'Windows 10',
      app_version: sys.version || '1.0.0'
    };
  }

  function candidates() {
    const list = (config.serverUrls || []).map(formatUrl).filter(Boolean);
    const primary = formatUrl(config.serverUrl || DEFAULT_SERVER_URL);
    const merged = [primary, ...list.filter(u => u !== primary)];
    return merged.length ? merged : [DEFAULT_SERVER_URL];
  }

  function logLine(level, tag, msg) {
    const line = `[${new Date().toISOString()}] [${level}] [${tag}] ${msg}`;
    console.log(line);
    if (config && config.prefs && config.prefs.enable_log) invoke('log', level, tag, msg).catch(() => {});
  }

  // ───────────────────────────── API 请求 ─────────────────────────────

  // 所有业务 HTTP 请求经 Go 外壳代发（net/http），页面运行在 file:// 下也不受 CORS 限制
  async function httpRequest(url, { method = 'GET', headers = {}, body = null, timeout = 15000 } = {}) {
    let r;
    try {
      r = await invoke('http:request', {
        url: String(url || ''),
        method,
        headers: headers || {},
        body: body === null || body === undefined ? '' : String(body),
        timeoutMs: timeout
      });
    } catch (e) {
      return { ok: false, status: 0, json: null, text: '', error: String((e && e.message) || e) };
    }
    if (!r) return { ok: false, status: 0, json: null, text: '', error: 'no response' };
    return { ok: !!r.ok, status: r.status || 0, json: r.json || null, text: r.text || '', error: r.error || '' };
  }

  async function apiCall(pathName, { method = 'GET', body = null, timeout = 30000 } = {}) {
    const base = formatUrl(config.serverUrl);
    const headers = { Accept: 'application/json' };
    if (body !== null && body !== undefined) headers['Content-Type'] = 'application/json';
    if (config.accessToken) headers['Authorization'] = `Bearer ${config.accessToken}`;
    const url = `${base}/api/v1/${String(pathName).replace(/^\/+/, '')}`;
    return httpRequest(url, {
      method, headers,
      body: body !== null && body !== undefined ? JSON.stringify(body) : null,
      timeout
    });
  }

  // ───────────────────────────── 认证流程（移植自 main.js） ─────────────────────────────

  let authEpoch = 0;
  const timers = { poll: null, retry: null, heartbeat: null };
  let lastAuthState = { type: 'waiting', message: '正在连接服务器...', showQr: false };
  let heartbeatFailCount = 0;

  function send(channel, payload) { emitLocal(channel, payload); }

  function setAuthState(state) {
    lastAuthState = state;
    send('auth:state', state);
    logLine('INFO', 'Auth', `state=${state.type} ${state.message || ''}`);
  }

  function clearAuthTimer(name) {
    if (timers[name]) { clearTimeout(timers[name]); timers[name] = null; }
  }
  function clearAuthTimers() {
    clearAuthTimer('poll'); clearAuthTimer('retry');
  }

  function isApproved() {
    return config.clientStatus === 'approved' && !!config.accessToken;
  }

  function saveAuthResp(data) {
    if (data.access_token) config.accessToken = data.access_token;
    if (typeof data.client_id === 'number') config.clientId = data.client_id;
    if (data.status) config.clientStatus = data.status;
    if (typeof data.enable_log === 'boolean') config.prefs.enable_log = data.enable_log;
    if (data.expires_at) config.expiresAt = data.expires_at;
    if (typeof data.server_name === 'string') config.serverName = data.server_name;
    if (typeof data.plan_name === 'string') config.planName = data.plan_name;
    saveConfig();
  }

  async function registerOn(base) {
    const info = deviceInfo();
    const body = { ...info };
    if (config.deviceLocation) body.note = config.deviceLocation;
    const res = await httpRequest(`${base}/api/v1/client/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      timeout: 15000
    });
    if (!res.ok && !res.json) throw new Error(`注册失败: ${res.status}`);
    const data = res.json && res.json.data;
    if (!data) throw new Error((res.json && res.json.message) || `注册失败: ${res.status}`);
    saveAuthResp(data);
    return data;
  }

  async function verifyOn(base) {
    if (!config.accessToken) return { ok: true, data: null };
    const res = await httpRequest(`${base}/api/v1/client/verify`, {
      headers: { Authorization: `Bearer ${config.accessToken}`, Accept: 'application/json' },
      timeout: 15000
    });
    if (res.ok && res.json && res.json.code === 0 && res.json.data) {
      const data = res.json.data;
      if (typeof data.enable_log === 'boolean') config.prefs.enable_log = data.enable_log;
      if (data.plan_name != null) config.planName = data.plan_name || '';
      if (data.expires_at) config.expiresAt = data.expires_at;
      if (data.server_name != null) config.serverName = data.server_name || '';
      saveConfig();
      return { ok: true, data };
    }
    return { ok: true, data: null };
  }

  function convertToVerifyResponse(r) {
    return {
      client_id: r.client_id,
      name: r.name || '',
      server_name: r.server_name,
      announcement: r.announcement,
      announcement_interval: r.announcement_interval,
      enable_log: r.enable_log,
      startup_media_enabled: r.startup_media_enabled,
      startup_media: r.startup_media,
      startup_media_type: r.startup_media_type,
      startup_duration: r.startup_duration,
      startup_skip_after: r.startup_skip_after,
      plan_name: r.plan_name,
      expires_at: r.expires_at,
      global_maintenance: r.global_maintenance,
      backup_servers: r.backup_servers,
      is_tester: r.is_tester
    };
  }

  const sleep = (ms) => new Promise(r => setTimeout(r, ms));

  async function verifyServers(epoch) {
    const list = candidates();
    let maintenanceResp = null;
    for (let i = 0; i < list.length; i++) {
      if (epoch !== authEpoch) return;
      const serverUrl = list[i];
      const label = i === 0 ? '主服务器' : `备用服务器 ${i}`;
      setAuthState({ type: 'waiting', message: `正在验证${label} ...`, showQr: false });
      config.serverUrl = serverUrl;
      let attempt;
      try { attempt = await verifyOn(serverUrl); } catch (e) { continue; }
      if (epoch !== authEpoch) return;
      if (attempt.data) {
        const resp = attempt.data;
        if (resp.global_maintenance && !resp.is_tester) { maintenanceResp = resp; continue; }
        config.serverUrl = serverUrl;
        saveConfig();
        if (i !== 0) registerToOtherServers(list, i, epoch);
        handleAuthSuccess(resp, epoch);
        return;
      }
      const reg = await registerToServer(serverUrl, epoch);
      if (epoch !== authEpoch) return;
      if (reg) { handleAuthSuccess(reg, epoch); return; }
    }
    if (epoch !== authEpoch) return;
    if (maintenanceResp) handleAuthSuccess(maintenanceResp, epoch);
    else await registerToServers(epoch);
  }

  async function registerToServer(serverUrl, epoch) {
    config.serverUrl = serverUrl;
    try {
      const result = await registerOn(serverUrl);
      if (epoch !== authEpoch) return null;
      if (result.status === 'approved' && !result.global_maintenance) {
        saveConfig();
        return convertToVerifyResponse(result);
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  async function registerToOtherServers(list, excludeIndex, epoch) {
    for (let i = 0; i < list.length; i++) {
      if (i === excludeIndex || epoch !== authEpoch) continue;
      try {
        config.serverUrl = list[i];
        const result = await registerOn(list[i]);
        if (epoch !== authEpoch) return;
        if (result.status === 'approved') saveConfig();
      } catch (_) { /* ignore */ }
    }
    config.serverUrl = list[excludeIndex];
    saveConfig();
  }

  async function registerToServers(epoch) {
    const list = candidates();
    let maintenanceResult = null;
    setAuthState({ type: 'waiting', message: '正在注册设备...', showQr: false });
    for (let i = 0; i < list.length; i++) {
      if (epoch !== authEpoch) return;
      const serverUrl = list[i];
      const label = i === 0 ? '主服务器' : `备用服务器 ${i}`;
      setAuthState({ type: 'waiting', message: `正在连接${label} ...`, showQr: false });
      config.serverUrl = serverUrl;
      let result;
      try { result = await registerOn(serverUrl); } catch (e) { continue; }
      if (epoch !== authEpoch) return;
      if (result.status === 'approved') {
        if (result.global_maintenance && !result.is_tester) { maintenanceResult = result; continue; }
        saveConfig();
        handleAuthSuccess(convertToVerifyResponse(result), epoch);
        return;
      }
      if (result.status === 'pending') {
        saveConfig();
        setAuthState({
          type: 'pending',
          message: `设备已注册，等待管理员审批...\n\n设备ID: ${config.deviceId}`,
          deviceId: config.deviceId,
          showQr: true
        });
        startAuthPolling(epoch);
        return;
      }
      if (result.status === 'rejected') {
        setAuthState({ type: 'rejected', message: '设备注册被拒绝\n请联系管理员', showQr: true });
        return;
      }
      if (result.status === 'banned') {
        setAuthState({ type: 'banned', message: '设备已被封禁\n请联系管理员', showQr: true });
        return;
      }
    }
    if (epoch !== authEpoch) return;
    if (maintenanceResult) { handleAuthSuccess(convertToVerifyResponse(maintenanceResult), epoch); return; }
    setAuthState({ type: 'all_failed', message: '所有服务器均无法连接，15秒后自动重试...\n请检查配置信息', showQr: true });
    clearAuthTimer('retry');
    timers.retry = setTimeout(() => { timers.retry = null; startAuthFlow(); }, 15000);
  }

  function startAuthPolling(epoch) {
    clearAuthTimer('poll');
    const tick = async () => {
      if (epoch !== authEpoch) return;
      let delay = 10000;
      try {
        if (config.accessToken) {
          const v = await verifyOn(config.serverUrl);
          if (epoch !== authEpoch) return;
          if (v.data) {
            config.clientStatus = 'approved';
            saveConfig();
            handleAuthSuccess(v.data, epoch);
            return;
          }
        }
        const result = await registerOn(config.serverUrl);
        if (epoch !== authEpoch) return;
        if (result.status === 'approved') {
          if (result.global_maintenance && !result.is_tester) {
            setAuthState({ type: 'maintenance', message: '系统维护中，正在寻找可用服务器...', showQr: true });
            delay = 15000;
          } else {
            handleAuthSuccess(convertToVerifyResponse(result), epoch);
            return;
          }
        } else if (result.status === 'rejected') {
          setAuthState({ type: 'rejected', message: '设备注册被拒绝\n请联系管理员', showQr: true });
          return;
        } else if (result.status === 'banned') {
          setAuthState({ type: 'banned', message: '设备已被封禁\n请联系管理员', showQr: true });
          return;
        }
      } catch (_) { delay = 15000; }
      if (epoch !== authEpoch) return;
      clearAuthTimer('poll');
      timers.poll = setTimeout(tick, delay);
    };
    clearAuthTimer('poll');
    timers.poll = setTimeout(tick, 10000);
  }

  async function handleAuthSuccess(resp, epoch) {
    if (epoch !== authEpoch) return;
    if (Array.isArray(resp.backup_servers) && resp.backup_servers.length) {
      const current = formatUrl(config.serverUrl);
      const local = (config.serverUrls || []).map(formatUrl);
      const backup = resp.backup_servers.map(u => decodeMaybeBase64(u) || formatUrl(u)).filter(isValidHttpUrl);
      const merged = [current, ...local, ...backup].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i);
      config.serverUrls = merged;
      saveConfig();
    }
    if (resp.global_maintenance && !resp.is_tester) {
      setAuthState({ type: 'maintenance', message: '系统维护中，正在寻找可用服务器...', showQr: true });
      clearAuthTimer('retry');
      timers.retry = setTimeout(() => { timers.retry = null; startAuthFlow(); }, 15000);
      return;
    }
    clearAuthTimers();
    config.clientStatus = 'approved';
    config.m3uActive = false;
    saveConfig(true);
    startHeartbeat();
    setAuthState({
      type: 'success',
      data: {
        clientId: resp.client_id || config.clientId || 0,
        announcement: resp.announcement || '',
        announcementInterval: resp.announcement_interval || 0,
        startupMediaEnabled: !!resp.startup_media_enabled,
        startupMedia: resp.startup_media || '',
        startupMediaType: resp.startup_media_type || 'image',
        startupDuration: resp.startup_duration || 5,
        startupSkipAfter: resp.startup_skip_after || 0,
        globalMaintenance: !!resp.global_maintenance,
        isTester: !!resp.is_tester,
        planName: resp.plan_name || config.planName || '',
        expiresAt: resp.expires_at || config.expiresAt || '',
        serverName: resp.server_name || config.serverName || ''
      }
    });
  }

  function startAuthFlow() {
    clearAuthTimers();
    const epoch = ++authEpoch;
    (async () => {
      if (isApproved()) await verifyServers(epoch);
      else await registerToServers(epoch);
    })().catch(e => {
      if (epoch !== authEpoch) return;
      logLine('ERROR', 'Auth', String(e && e.stack || e));
      setAuthState({ type: 'all_failed', message: '所有服务器均无法连接，15秒后自动重试...\n请检查配置信息', showQr: true });
      clearAuthTimer('retry');
      timers.retry = setTimeout(() => { timers.retry = null; startAuthFlow(); }, 15000);
    });
  }

  function startHeartbeat() {
    clearAuthTimer('heartbeat');
    heartbeatFailCount = 0;
    const tick = async () => {
      const epoch = authEpoch;
      try {
        const v = await verifyOn(config.serverUrl);
        if (epoch !== authEpoch) return;
        heartbeatFailCount = 0;
        if (v.data && v.data.global_maintenance && !v.data.is_tester) {
          setAuthState({ type: 'maintenance', message: '系统维护中，正在寻找可用服务器...', showQr: true });
          startAuthFlow();
          return;
        }
        if (!v.data && config.accessToken) { startAuthFlow(); return; }
      } catch (_) {
        if (epoch !== authEpoch) return;
        heartbeatFailCount++;
        if (heartbeatFailCount >= 2) {
          heartbeatFailCount = 0;
          setAuthState({ type: 'reconnect', message: '当前服务器连接中断，正在寻找可用服务器...', showQr: true });
          startAuthFlow();
          return;
        }
      }
      clearAuthTimer('heartbeat');
      timers.heartbeat = setTimeout(tick, 3 * 60 * 1000);
    };
    clearAuthTimer('heartbeat');
    timers.heartbeat = setTimeout(tick, 3 * 60 * 1000);
  }

  // ───────────────────────────── 频道记忆（LRU 2000） ─────────────────────────────

  function ensureMemory(id) {
    const key = String(id);
    if (!config.channelMemory[key]) config.channelMemory[key] = {};
    config.channelMemory[key].lastUpdateTime = Date.now();
    return config.channelMemory[key];
  }
  function enforceLru() {
    const keys = Object.keys(config.channelMemory);
    const MAX = 2000;
    if (keys.length <= MAX) return;
    keys.sort((a, b) => (config.channelMemory[a].lastUpdateTime || 0) - (config.channelMemory[b].lastUpdateTime || 0));
    for (const k of keys.slice(0, keys.length - MAX)) delete config.channelMemory[k];
  }

  // ───────────────────────────── 服务器地址修改（共用：设置面板 / 局域网配置页） ─────────────────────────────

  function applyServerChange(input, location, urls) {
    const list = Array.isArray(urls) && urls.length ? urls.map(formatUrl).filter(isValidHttpUrl) : parseMultipleUrls(input);
    if (!list.length) return { ok: false, error: '请输入有效的服务器地址（http:// 或 https://）' };
    config.deviceLocation = (location || '').trim();
    config.m3uActive = false;
    config.serverUrl = list[0];
    config.serverUrls = list;
    config.accessToken = '';
    config.clientStatus = 'pending';
    config.clientId = 0;
    saveConfig(true);
    send('server:changed', { serverUrl: config.serverUrl, serverUrls: config.serverUrls });
    startAuthFlow();
    return { ok: true, serverUrl: config.serverUrl, serverUrls: list };
  }

  rpcHandlers.lanSave = function (rawInput, location) {
    const r = applyServerChange(rawInput, location, null);
    if (!r.ok) throw new Error(r.error || 'invalid');
    return r;
  };

  // 画中画（小窗）功能已移除：最小化就是普通最小化，不再把窗口缩成小窗。
  function syncPipEnabled() {}

  // ───────────────────────────── M3U 播放列表模式 ─────────────────────────────
  // config.m3uSource 非空表示当前处于 M3U 模式：跳过服务器认证/心跳，直接加载该本地文件或订阅链接。
  function enterM3UMode(source) {
    clearAuthTimers();
    authEpoch++;
    config.m3uSource = String(source || '').trim();
    config.m3uActive = true;
    saveConfig(true);
    setAuthState({ type: 'm3u', source: config.m3uSource, showQr: false });
  }

  function leaveM3UToServer() {
    // 只退出 M3U 模式，保留上次的 m3uSource，方便再次切回时自动带出
    config.m3uActive = false;
    saveConfig(true);
    startAuthFlow();
  }

  let hasPlay = false;

  // ───────────────────────────── 初始化 ─────────────────────────────

  const ready = (async () => {
    try { sys = (await invoke('sys:info')) || sys; } catch (_) { /* ignore */ }
    let loaded = null;
    try { loaded = await invoke('config:load'); } catch (_) { /* ignore */ }
    const base = defaultConfig();
    const parsed = loaded && typeof loaded === 'object' ? loaded : {};
    config = {
      ...base,
      ...parsed,
      prefs: { ...base.prefs, ...(parsed.prefs || {}) },
      channelMemory: parsed.channelMemory || {}
    };
    if (!Array.isArray(config.serverUrls)) config.serverUrls = [];
    if (!config.deviceId) config.deviceId = uuid();
    if (typeof config.m3uSource !== 'string') config.m3uSource = '';
    // 旧配置没有 m3uActive 字段：沿用「m3uSource 非空即 M3U 模式」的旧行为
    if (typeof parsed.m3uActive !== 'boolean') config.m3uActive = !!config.m3uSource;
    if (!loaded) saveConfig(true);
    syncPipEnabled();
  })();

  // ───────────────────────────── window.mp（与 Electron preload 对齐） ─────────────────────────────

  function on(channel, cb) {
    (listeners[channel] = listeners[channel] || []).push(cb);
    return () => {
      const arr = listeners[channel] || [];
      const i = arr.indexOf(cb);
      if (i >= 0) arr.splice(i, 1);
    };
  }

  const mpObj = {
    bootstrap: async () => {
      await ready;
      const info = deviceInfo();
      return {
        version: sys.version || '1.0.0',
        versionCode: APP_VERSION_CODE,
        serverUrl: formatUrl(config.serverUrl),
        serverUrls: config.serverUrls,
        serverName: config.serverName || '',
        planName: config.planName || '',
        expiresAt: config.expiresAt || '',
        deviceId: config.deviceId,
        deviceLocation: config.deviceLocation || '',
        prefs: config.prefs,
        lastChannelId: config.lastChannelId,
        lastGroupId: config.lastGroupId,
        auth: lastAuthState,
        hostname: info.name,
        deviceModel: info.device_model,
        deviceOs: info.device_os,
        platform: sys.platform || 'win32'
      };
    },

    api: async (pathName, opts = {}) => {
      await ready;
      try {
        const res = await apiCall(pathName, { method: opts.method || 'GET', body: opts.body, timeout: opts.timeout || 30000 });
        return { ok: res.ok, status: res.status, json: res.json, text: res.ok ? undefined : res.text };
      } catch (e) {
        return { ok: false, status: 0, error: String((e && e.message) || e) };
      }
    },

    prefsGet: async () => { await ready; return config.prefs; },

    prefsSet: async (key, value) => {
      await ready;
      if (!Object.prototype.hasOwnProperty.call(DEFAULT_PREFS, key)) return { ok: false };
      config.prefs[key] = value;
      saveConfig();
      if (key === 'volume') await invoke('mpv:set-volume', value).catch(() => {});
      else if (key === 'brightness') await invoke('mpv:set-brightness', value).catch(() => {});
      else if (key === 'scale_mode') await invoke('mpv:set-scale', Number(value) || 0).catch(() => {});
      else if (key === 'enable_log') logLine('INFO', 'App', 'logging toggled');
      return { ok: true };
    },

    setLast: async (channelId, groupId) => {
      await ready;
      if (typeof channelId === 'number') config.lastChannelId = channelId;
      if (typeof groupId === 'number') config.lastGroupId = groupId;
      saveConfig();
      return { ok: true };
    },

    memory: {
      get: async (id) => { await ready; return config.channelMemory[String(id)] || null; },
      updateLine: async (id, lineIndex) => { await ready; ensureMemory(id).lineIndex = lineIndex; enforceLru(); saveConfig(); return { ok: true }; },
      updateDecoder: async (id, decoderMode) => { await ready; ensureMemory(id).decoderMode = decoderMode; enforceLru(); saveConfig(); return { ok: true }; },
      updateCore: async (id, playerCore) => { await ready; ensureMemory(id).playerCore = playerCore; enforceLru(); saveConfig(); return { ok: true }; },
      updateTracks: async (id, audioTrackId, subtitleTrackId) => {
        await ready;
        const mem = ensureMemory(id);
        if (audioTrackId != null) mem.audioTrackId = audioTrackId;
        if (subtitleTrackId != null) mem.subtitleTrackId = subtitleTrackId;
        enforceLru(); saveConfig(); return { ok: true };
      },
      setIndependent: async (id, onFlag, decoderMode, playerCore) => {
        await ready;
        const key = String(id);
        const mem = config.channelMemory[key] || {};
        if (onFlag) {
          mem.decoderMode = decoderMode;
          mem.playerCore = playerCore;
          mem.lastUpdateTime = Date.now();
          config.channelMemory[key] = mem;
        } else {
          delete mem.decoderMode;
          delete mem.playerCore;
          if (!Object.keys(mem).some(k => k !== 'lastUpdateTime' && mem[k] != null)) delete config.channelMemory[key];
        }
        saveConfig(); return { ok: true };
      }
    },

    m3u: {
      pickFile: async () => {
        try { return await invoke('m3u:pick-file'); } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
      },
      load: async (source) => {
        await ready;
        const src = String(source || '').trim();
        if (!src) return { ok: false, error: '未指定 M3U 来源' };
        if (/^https?:\/\//i.test(src)) {
          try {
            const r = await invoke('http:request', { url: src, method: 'GET', timeoutMs: 20000 });
            if (!r || !r.ok) return { ok: false, error: (r && r.error) || ('HTTP ' + ((r && r.status) || 0)) };
            return { ok: true, text: r.text || '', source: src };
          } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
        }
        try {
          const r = await invoke('m3u:read-file', src);
          return (r && typeof r === 'object') ? r : { ok: false, error: '读取失败' };
        } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
      },
      fetch: async (url, timeoutMs) => {
        await ready;
        const u = String(url || '').trim();
        if (!/^https?:\/\//i.test(u)) return { ok: false, error: '无效的地址' };
        try {
          const r = await invoke('http:request', { url: u, method: 'GET', timeoutMs: Number(timeoutMs) || 30000 });
          if (!r || !r.ok) return { ok: false, error: (r && r.error) || ('HTTP ' + ((r && r.status) || 0)) };
          return { ok: true, text: r.text || '' };
        } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
      },
      getSource: async () => { await ready; return config.m3uSource || ''; },
      start: async (source) => {
        await ready;
        const src = String(source || '').trim();
        if (!src) return { ok: false, error: '请输入 M3U 地址或选择本地文件' };
        enterM3UMode(src);
        return { ok: true, source: src };
      },
      clear: async () => {
        await ready;
        leaveM3UToServer();
        return { ok: true };
      }
    },

    auth: {
      getState: () => lastAuthState,
      restart: () => { startAuthFlow(); return { ok: true }; },
      setServer: async (input, location, urls) => { await ready; return applyServerChange(input, location, urls); },
      qr: async () => {
        try { return await invoke('qr:get'); } catch (e) { return { url: '', dataUrl: '' }; }
      },
      onState: (cb) => on('auth:state', cb),
      onServerChanged: (cb) => on('server:changed', cb)
    },

    player: {
      play: async (req) => {
        await ready;
        hasPlay = true;
        try { return await invoke('mpv:play', req); } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
      },
      stop: async () => { hasPlay = false; try { return await invoke('mpv:stop'); } catch (e) { return { ok: false }; } },
      pause: (paused) => invoke('mpv:pause', !!paused).catch(() => ({ ok: false })),
      seek: (time) => invoke('mpv:seek', time).catch(() => ({ ok: false })),
      setVolume: (v) => invoke('mpv:set-volume', v).catch(() => ({ ok: false })),
      setBrightness: (v) => invoke('mpv:set-brightness', v).catch(() => ({ ok: false })),
      setScaleMode: (mode) => invoke('mpv:set-scale', mode).catch(() => ({ ok: false })),
      setAudioTrack: (id) => invoke('mpv:set-audio', id).catch(() => ({ ok: false })),
      setSubtitleTrack: (id) => invoke('mpv:set-subtitle', id).catch(() => ({ ok: false })),
      reload: () => invoke('mpv:reload').catch(() => ({ ok: false })),
      getState: () => invoke('mpv:get-state').catch(() => null),
      getLogs: () => invoke('mpv:get-logs').catch(() => []),
      onEvent: (cb) => on('player:event', cb)
    },

    win: {
      toggleFullscreen: () => invoke('window:toggle-fullscreen').catch(() => false),
      isFullscreen: () => invoke('window:is-fullscreen').catch(() => false),
      enterPip: () => invoke('window:enter-pip').catch(() => false),
      exitPip: () => invoke('window:exit-pip').catch(() => false),
      minimize: () => invoke('window:minimize').catch(() => {}),
      close: () => invoke('window:close').catch(() => {}),
      quit: () => invoke('app:quit').catch(() => {}),
      onFullscreen: (cb) => on('window:fullscreen', cb),
      onPip: (cb) => on('pip:state', cb)
    },

    app: {
      setAutoStart: (enabled) => invoke('app:set-auto-start', !!enabled).catch(e => ({ ok: false, error: String(e) })),
      openExternal: (url) => invoke('app:open-external', url).catch(() => ({ ok: false })),
      openLogs: () => invoke('app:open-logs').catch(() => ({ ok: false })),
      getAbout: async () => { await ready; return invoke('app:get-about', config.deviceId); },
      checkUpdate: async () => {
        await ready;
        try {
          const res = await apiCall('update?arch=windows-amd64');
          if (res.ok && res.json && res.json.code === 0 && res.json.data && res.json.data.version_code > 0) {
            return { ok: true, versionCode: APP_VERSION_CODE, update: res.json.data };
          }
          return { ok: true, versionCode: APP_VERSION_CODE, update: null };
        } catch (e) {
          return { ok: false, error: String((e && e.message) || e) };
        }
      }
    }
  };

  window.mp = mpObj;

  ready.then(() => {
    // 记住上次的 M3U 源与当前模式：上次处于 M3U 模式才自动加载，否则走服务器认证
    if (config.m3uActive && config.m3uSource) enterM3UMode(config.m3uSource);
    else startAuthFlow();
  }).catch(e => console.error('[host] init failed', e));
})();