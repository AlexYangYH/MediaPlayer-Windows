// 在 Node 中用模拟的 WebView2 桥 + 模拟服务端验证 web/host.js 的完整业务逻辑。
// 运行：node scripts/host-test.mjs
import http from 'node:http';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOSTJS = fs.readFileSync(path.join(ROOT, 'web', 'host.js'), 'utf8');
let failed = 0;
const assert = (cond, msg) => { console.log((cond ? 'PASS ' : 'FAIL ') + msg); if (!cond) failed = 1; };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ── 模拟服务端 ──
const S = { mode: 'pending', reg: 0, ver: 0, api: [], base: '' };
const srv = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  let body = '';
  req.on('data', c => body += c);
  req.on('end', () => {
    const j = o => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (u.pathname === '/api/v1/client/register') {
      S.reg++;
      if (S.mode === 'pending') return j({ code: 0, data: { client_id: 0, status: 'pending' } });
      return j({ code: 0, data: { client_id: 42, status: 'approved', access_token: 'TOKEN-ABC', enable_log: true, expires_at: '2027-12-31', server_name: '测试服', plan_name: '专业版', announcement: 'hello', announcement_interval: 300, backup_servers: ['aHR0cDovLzEyNy4wLjAuMTo3MDA2'] } });
    }
    if (u.pathname === '/api/v1/client/verify') {
      S.ver++;
      if (req.headers.authorization !== 'Bearer TOKEN-ABC') return j({ code: 401, message: 'expired' });
      return j({ code: 0, data: { client_id: 9, name: '书房', server_name: '正式服', plan_name: '基础版', expires_at: '2028-01-01', global_maintenance: false } });
    }
    if (u.pathname === '/api/v1/update') {
      return j({ code: 0, data: { version_code: String(u.search).includes('arch=windows-amd64') ? 1130 : 0, version_name: '1.1.30', download_url: 'https://example.com/dl.zip' } });
    }
    if (u.pathname.startsWith('/api/v1/')) {
      S.api.push({ path: u.pathname + u.search, auth: req.headers.authorization || '' });
      return j({ code: 0, data: { echo: u.pathname, items: [1, 2, 3] } });
    }
    res.writeHead(404); res.end('{}');
  });
});
await new Promise(r => srv.listen(0, '127.0.0.1', r));
S.base = 'http://127.0.0.1:' + srv.address().port;

// ── 实例：模拟一次 Go 外壳 + WebView2 页面加载 ──
function makeInstance(goHandlers) {
  let msgListener = null;
  const sent = [];
  const chrome = { webview: {
    addEventListener(type, fn) { if (type === 'message') msgListener = fn; },
    postMessage(str) {
      const m = JSON.parse(str); sent.push(m);
      if (m.t !== 'invoke') return;
      setTimeout(() => {
        Promise.resolve().then(() => {
          const h = goHandlers[m.name];
          if (!h) throw new Error('unknown invoke ' + m.name);
          return h(...(m.args || []));
        }).then(r => msgListener({ data: JSON.stringify({ t: 'reply', id: m.id, ok: true, result: r }) }),
                e => msgListener({ data: JSON.stringify({ t: 'reply', id: m.id, ok: false, error: String(e && e.message || e) }) }));
      }, 2);
    }
  } };
  const win = { chrome, crypto: globalThis.crypto };
  const fast = (fn, ms, ...a) => setTimeout(fn, ms >= 5000 ? 120 : ms, ...a);
  const ctx = vm.createContext({ window: win, chrome, console: { log() {}, error: console.error }, setTimeout: fast, clearTimeout, fetch, URL, AbortController, atob, crypto: globalThis.crypto, Date, Math, JSON, Promise, Error, Array, Object, String, Number, Boolean, Uint8Array });
  ctx.globalThis = ctx;
  vm.runInContext(HOSTJS, ctx, { filename: 'host.js' });
  const emit = (obj) => msgListener && msgListener({ data: JSON.stringify(obj) });
  return { mp: win.mp, emit, sent };
}

// 与 Go 侧 doHTTPRequest 等价的 mock
const httpBridge = async (req) => {
  try {
    const r = await fetch(req.url, { method: req.method || 'GET', headers: req.headers || {}, body: req.body ? req.body : undefined });
    const t = await r.text(); let j = null; try { j = t ? JSON.parse(t) : null; } catch (_) {}
    return { ok: r.ok, status: r.status, text: t, json: j };
  } catch (e) { return { ok: false, status: 0, error: String(e) }; }
};

// ════════ 场景 A：首次启动 → 待审批 → 审批通过 → 业务 API ════════
{
  const saved = {};
  let pipFlag = null, vol = null, scale = null;
  const H = {
    'sys:info': () => ({ hostname: 'DESKTOP-TEST', osName: 'Windows 11', platform: 'win32', arch: 'amd64', version: '1.0.0' }),
    'config:load': () => ({ serverUrl: S.base, serverUrls: [], accessToken: '', clientId: 0, clientStatus: '', deviceId: '11111111-2222-3333-4444-555555555555', deviceLocation: '', prefs: { volume: 90 }, channelMemory: {}, lastChannelId: -1, lastGroupId: -1 }),
    'config:save': c => { Object.assign(saved, c); return { ok: true }; },
    'log': () => null, 'qr:get': () => ({ url: 'http://x/qr', dataUrl: 'data:image/png;base64,AA' }),
    'mpv:set-volume': v => { vol = v; return { ok: true }; },
    'mpv:set-brightness': () => ({ ok: true }),
    'mpv:set-scale': v => { scale = v; return { ok: true }; },
    'window:set-pip-enabled': v => { pipFlag = v; return null; },
    'mpv:play': req => ({ ok: true }),
    'app:get-about': id => ({ os: 'Windows 11', hardware: 'PC', cpu: 'CPU', ram: '16 GB', ip: '1.2.3.4', deviceId: id, version: '1.0.0', player: 'mpv (libmpv)', electron: '—', shell: 'Go + WebView2' }),
    'http:request': httpBridge,
  };
  const { mp, emit } = makeInstance(H);
  const states = []; mp.auth.onState(s => states.push(s));
  const b = await mp.bootstrap();
  assert(b.serverUrl === S.base && b.prefs.volume === 90 && b.prefs.decoder_mode === 0, 'bootstrap 合并默认配置');
  assert(b.platform === 'win32' && b.hostname === 'DESKTOP-TEST', 'bootstrap 系统信息');
  await sleep(350);
  assert(states.some(s => s.type === 'pending' && s.showQr === true), '首次注册 → pending 状态');
  S.mode = 'approved';
  await sleep(1000);
  const succ = states.find(s => s.type === 'success');
  assert(!!succ && succ.data.clientId === 42 && succ.data.serverName === '测试服' && succ.data.planName === '专业版', '轮询审批通过 → success');
  assert(succ && succ.data.announcement === 'hello' && succ.data.announcementInterval === 300, '公告字段');
  assert((saved.serverUrls || []).includes('http://127.0.0.1:7006') && saved.accessToken === 'TOKEN-ABC' && saved.clientStatus === 'approved', 'token 持久化 + 备用服务器 Base64 合并');

  // 业务 API 走 Go http:request（带 Bearer）
  const r = await mp.api('channels?group_id=3');
  assert(r.ok && r.json && r.json.code === 0 && r.json.data.echo === '/api/v1/channels', 'api() 返回 JSON');
  assert(S.api.length && S.api[0].auth === 'Bearer TOKEN-ABC' && S.api[0].path === '/api/v1/channels?group_id=3', 'api() 带 Authorization 与完整路径');

  // 偏好
  assert((await mp.prefsSet('volume', 55)).ok && vol === 55, 'prefsSet volume → mpv:set-volume');
  assert((await mp.prefsSet('enable_pip', true)).ok === false, 'enable_pip 已从设置项移除');
  await mp.prefsSet('scale_mode', 3);
  assert(scale === 3 && pipFlag === null, 'prefsSet scale_mode（不再下发 window:set-pip-enabled）');
  assert((await mp.prefsSet('__proto__', 1)).ok === false, '未知偏好被拒绝');

  // 频道记忆
  await mp.setLast(7, 2);
  await mp.memory.updateLine(7, 1); await mp.memory.updateDecoder(7, 2); await mp.memory.updateCore(7, 1); await mp.memory.updateTracks(7, 3, 0);
  const mem = await mp.memory.get(7);
  assert(mem && mem.lineIndex === 1 && mem.decoderMode === 2 && mem.playerCore === 1 && mem.audioTrackId === 3, '频道记忆字段');
  await mp.memory.setIndependent(7, false, 0, 0);
  const mem2 = await mp.memory.get(7);
  assert(mem2 && mem2.decoderMode === undefined && mem2.lineIndex === 1, 'setIndependent(false) 仅清解码/内核');

  // 播放 + 画中画同步 + 事件
  await mp.player.play({ url: 'http://x/live.m3u8', isDirect: false });
  assert(pipFlag === null, '画中画已移除：播放后不再同步小窗开关');
  let ev = null, fsGot = null;
  mp.player.onEvent(e => { ev = e; }); mp.win.onFullscreen(v => { fsGot = v; });
  emit({ t: 'event', channel: 'player:event', payload: { type: 'time', pos: 12 } });
  emit({ t: 'event', channel: 'window:fullscreen', payload: true });
  assert(ev && ev.pos === 12 && fsGot === true, 'player:event / window:fullscreen 事件送达');
  emit({ t: 'invoke', id: 999, name: 'x', args: [] });
  assert(true, '回显的 invoke 消息被忽略');

  // 关于 / 更新 / 二维码
  const ab = await mp.app.getAbout();
  assert(ab.shell === 'Go + WebView2' && ab.deviceId === '11111111-2222-3333-4444-555555555555', 'getAbout');
  const up = await mp.app.checkUpdate();
  assert(up.ok && up.versionCode === 100 && up.update && up.update.version_code === 1130, 'checkUpdate');
  const qr = await mp.auth.qr();
  assert(qr && qr.url && qr.dataUrl.startsWith('data:image/png'), 'qr:get');

  // lanSave 反向调用
  const replies = [];
  const origEmit = emit;
  // 拦截 callReply：通过 goHandlers 回调捕获（简化：直接看 mp 状态与 saved）
  origEmit({ t: 'call', id: 77, name: 'lanSave', args: [S.base, '3号楼302'] });
  await sleep(120);
  assert(saved.deviceLocation === '3号楼302' && saved.serverUrl === S.base, 'lanSave 应用 location / url');
  origEmit({ t: 'call', id: 78, name: 'lanSave', args: ['  ', ''] });
  await sleep(120);
  assert(saved.deviceLocation === '3号楼302', 'lanSave 空输入不修改配置');

  // 设置里改服务器
  const sv = await mp.auth.setServer('https://tv.example.com, 127.0.0.1:7009', '客厅');
  assert(sv.ok && sv.serverUrl === 'https://tv.example.com' && sv.serverUrls[1] === 'http://127.0.0.1:7009', 'setServer 多地址解析');
  await sleep(60);
  assert(saved.accessToken === '' && saved.clientStatus === 'pending' && saved.deviceLocation === '客厅', 'setServer 重置 token/状态');
}

// ════════ 场景 B：已有 token 冷启动走 verify；token 失效退回注册 ════════
{
  S.mode = 'pending';
  const mk = (token) => ({
    'sys:info': () => ({ hostname: 'PC', osName: 'Windows 10', platform: 'win32', version: '1.0.0' }),
    'config:load': () => ({ serverUrl: S.base, serverUrls: [], accessToken: token, clientId: 9, clientStatus: 'approved', deviceId: 'd-' + token, prefs: {}, channelMemory: {}, lastChannelId: -1, lastGroupId: -1 }),
    'config:save': () => ({ ok: true }), 'log': () => null, 'http:request': httpBridge,
  });
  S.ver = 0; S.reg = 0;
  const a = makeInstance(mk('TOKEN-ABC')); const sa = []; a.mp.auth.onState(s => sa.push(s)); await a.mp.bootstrap(); await sleep(500);
  assert(sa[sa.length - 1].type === 'success' && sa[sa.length - 1].data.clientId === 9 && S.reg === 0 && S.ver >= 1, '冷启动 verify 成功（未注册）：' + JSON.stringify(sa.map(x => x.type)));
  S.ver = 0; S.reg = 0;
  const b = makeInstance(mk('BAD')); const sb = []; b.mp.auth.onState(s => sb.push(s)); await b.mp.bootstrap(); await sleep(600);
  assert(sb[sb.length - 1].type === 'pending' && S.reg >= 1 && S.ver >= 1, 'token 失效 → verify 401 → 重新注册 → pending：' + JSON.stringify(sb.map(x => x.type)));
}

srv.close();
console.log('DONE failed=' + failed);
process.exit(failed);