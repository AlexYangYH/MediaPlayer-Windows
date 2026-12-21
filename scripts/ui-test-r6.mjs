// Playwright UI 回归：用 __hostPost 假宿主加载 web/index.html，验证 r6 设置/键位/面板行为
import { createRequire } from 'node:module';
const require = createRequire('/opt/vm/preinstall/npm-global/lib/node_modules/');
const { chromium } = require('playwright');

const url = 'file:///home/user/Doubao/chats/38461087403333378/mediaplayer-windows-go/web/index.html';
const browser = await chromium.launch({ executablePath: '/usr/local/bin/chromium', args: ['--no-sandbox'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
page.on('pageerror', (e) => console.log('PAGEERROR', e.message));

await page.addInitScript(() => {
  window.__hostPost = (raw) => {
    let m; try { m = JSON.parse(raw); } catch (_) { return; }
    if (!m || m.t !== 'invoke') return;
    window.__calls = window.__calls || [];
    window.__calls.push({ name: m.name, args: m.args });
    const reply = (result) => setTimeout(() => window.__hostEmit(JSON.stringify({ t: 'reply', id: m.id, ok: true, result })), 0);
    switch (m.name) {
      case 'sys:info': reply({ hostname: 'PC', os: 'Windows 11', arch: 'amd64' }); break;
      case 'config:load': reply({ prefs: {} }); break;
      case 'config:save': reply({ ok: true }); break;
      case 'http:request': {
        // 对认证接口（verify/register）不回复：让宿主的认证轮询一直挂起，避免测试中途 faked 数据被“认证页”重置
        const u = String((m.args && m.args[0] && m.args[0].url) || '');
        if (u.includes('/api/v1/client/verify') || u.includes('/api/v1/client/register')) break;
        reply({ ok: false, status: 0, error: 'offline' }); break;
      }
      case 'mpv:play': reply({ ok: true }); break;
      case 'window:toggle-fullscreen': reply(false); break;
      case 'window:enter-pip': reply(true); break;
      case 'window:exit-pip': reply(false); break;
      default: reply({ ok: true });
    }
  };
});
await page.goto(url);
await page.waitForTimeout(1200);

const results = [];
const check = (name, cond, extra = '') => { results.push(`${cond ? 'PASS' : 'FAIL'} ${name}${cond ? '' : ' :: ' + extra}`); };

// 造一个假频道数据并进入主界面
await page.evaluate(() => {
  const M = window.__MP; const S = M.S;
  S.authVisible = false; S.mainStarted = true;
  document.getElementById('authScreen').classList.add('hidden');
  S.groups = [{ id: 0, name: '全部' }, { id: 1, name: '央视' }];
  S.channels = [
    { id: 101, name: 'CCTV-1', group_id: 1, globalIndex: 0, lines: [{ stream_url: 'http://x/1.m3u8', stream_type: 'hls' }] },
    { id: 102, name: 'CCTV-2', group_id: 1, globalIndex: 1, lines: [{ stream_url: 'http://x/2.m3u8', stream_type: 'hls' }] }
  ];
  S.currentIndex = 0; S.currentChannelId = 101; S.currentGroupId = 0; S.filtered = S.channels.slice();
});
const press = async (key) => { await page.keyboard.down(key); await page.waitForTimeout(30); await page.keyboard.up(key); await page.waitForTimeout(80); };
const state = () => page.evaluate(() => {
  const S = window.__MP.S;
  return { panel: S.activePanel, zFocus: S.zFocus, osd: S.osdVisible, scale: S.prefs.scale_mode, input: !document.getElementById('channelInput').classList.contains('hidden'), inputText: document.getElementById('channelInputText').textContent, idx: S.currentIndex, pip: S.pipMode };
});

// 1) 设置菜单项清理
await page.evaluate(() => window.__MP.openSettings());
await page.waitForTimeout(100);
let txt = await page.evaluate(() => document.getElementById('settingsList').innerText);
for (const bad of ['开机自动启动', '检查更新', 'QQ群']) check(`设置不含「${bad}」`, !txt.includes(bad), txt);
for (const good of ['音量', '杜比音频', '画面比例', '解码模式', '网络缓存时长', '服务器地址', '显示频道台标', '全屏/画中画', '日志文件', '关于本机']) check(`设置含「${good}」`, txt.includes(good), txt);
const order = await page.evaluate(() => Array.from(document.querySelectorAll('#settingsList .set-item .s-label')).map(x => x.textContent));
check('音量在播放与画面第一项、杜比音频紧随其后', order[0] === '音量' && order[1] === '杜比音频', JSON.stringify(order.slice(0, 4)));
const secs = await page.evaluate(() => Array.from(document.querySelectorAll('#settingsList .set-section')).map(x => x.textContent).join(','));
check('设置分组为 播放与画面/网络/界面显示/系统', secs === '播放与画面,网络,界面显示,系统', secs);
check('窗口分组已合并（无 全屏播放/迷你小窗播放 独立项）', !txt.includes('全屏播放') && !txt.includes('迷你小窗播放'), txt);
const footerTxt = await page.evaluate(() => document.querySelector('.settings-footer').innerText);
check('底部操作提示已删除', !footerTxt.includes('鼠标右键') && !footerTxt.includes('↑↓'), footerTxt);
check('顶部固定音量条已移除', await page.evaluate(() => !document.getElementById('settingsVolume')));

// 2) 画面比例切换后立即刷新显示（定位到「画面比例」项）
const scaleIdx = await page.evaluate(() => Array.from(document.querySelectorAll('#settingsList .set-item')).findIndex(n => n.querySelector('.s-label').textContent === '画面比例'));
for (let i = 0; i < scaleIdx; i++) await press('ArrowDown');
const before = await page.evaluate(() => document.querySelector('#settingsList .set-item.focused .s-value').textContent);
check('焦点在画面比例项', (await page.evaluate(() => document.querySelector('#settingsList .set-item.focused .s-label').textContent)) === '画面比例');
await press('Enter');
const subOpened = await page.evaluate(() => ({
  subVisible: !document.getElementById('settingsFlyout').classList.contains('hidden'),
  subItems: Array.from(document.querySelectorAll('#settingsFlyout .sub-item .sub-label')).map(n => n.textContent),
  checked: (document.querySelector('#settingsFlyout .sub-item.current .sub-label') || {}).textContent
}));
check('画面比例 Enter 在侧边打开选项浮层', subOpened.subVisible && subOpened.subItems.length === 6 && subOpened.subItems.join(',') === '原始比例,铺满全屏,强制16:9,强制16:10,强制4:3,放大裁剪', JSON.stringify(subOpened));
check('下一级列表勾选当前值', subOpened.checked === before, JSON.stringify({ before, checked: subOpened.checked }));
await press('ArrowDown');
await press('Enter');
await page.waitForTimeout(100);
const after = await page.evaluate(() => ({
  v: document.querySelector('#settingsList .set-item.focused .s-value').textContent,
  mode: window.__MP.S.prefs.scale_mode,
  subClosed: document.getElementById('settingsFlyout').classList.contains('hidden'),
  mainVisible: !!document.querySelector('#settingsList .set-item')
}));
check('选项浮层选中后应用并实时刷新主列表显示', after.subClosed && after.mainVisible && after.v !== before && after.v === (await page.evaluate((m) => ({ 0: '原始比例', 5: '铺满全屏', 1: '强制16:9', 4: '强制16:10', 3: '强制4:3', 2: '放大裁剪' }[m] || '原始比例'), after.mode)), JSON.stringify({ before, after }));
// 再打开一次：按 ← 应只返回上一级（设置菜单仍开着）
await press('Enter');
await press('ArrowLeft');
const backState = await page.evaluate(() => ({ panel: window.__MP.S.activePanel, subHidden: document.getElementById('settingsFlyout').classList.contains('hidden') }));
check('选项浮层按 ← 收起浮层（不关闭设置）', backState.panel === 'settings' && backState.subHidden, JSON.stringify(backState));
await press('Escape');
check('Esc 关闭设置', (await state()).panel === null);

// 3) 键位：回车 = 信息栏；空格 = 播放/停止
await page.evaluate(() => window.__MP.hideOsd());
await press('Enter');
check('回车显示信息栏', (await state()).osd === true);
await page.evaluate(() => window.__MP.hideOsd());
await page.waitForTimeout(100);
await press('Enter');
check('回车再次显示信息栏', (await state()).osd === true);
await page.evaluate(() => { window.__calls = []; window.__MP.hideOsd(); });
await press('Space');
let stSpace = await page.evaluate(() => ({ stopped: !!window.__MP.S.stopped, ph: document.getElementById('videoPlaceholder').classList.contains('show'), osd: window.__MP.S.osdVisible, info: document.getElementById('osdInfo').textContent }));
check('空格停止播放（占位画面 + 信息栏提示）', stSpace.stopped === true && stSpace.ph === true && stSpace.osd === true && stSpace.info.includes('已停止播放'), JSON.stringify(stSpace));
await press('Space');
stSpace = await page.evaluate(() => ({ stopped: !!window.__MP.S.stopped, ph: document.getElementById('videoPlaceholder').classList.contains('show'), plays: (window.__calls || []).filter(c => c.name === 'mpv:play').length }));
check('再按空格恢复播放', stSpace.stopped === false && stSpace.ph === false && stSpace.plays > 0, JSON.stringify(stSpace));

// 4) 数字键换台：按 2 → 输入框显示 2 → 1.5 秒后切到频道 002；Enter / I 仍无效
await press('2');
let stDigit = await state();
check('数字键显示频道号输入框', stDigit.input === true && stDigit.inputText === '2', JSON.stringify(stDigit));
await page.waitForTimeout(1700);
stDigit = await state();
check('数字键 2 换台到第 2 个频道', stDigit.idx === 1 && stDigit.input === false, JSON.stringify(stDigit));
check('Enter 不再打开线路面板', (await state()).panel === null, JSON.stringify(await state()));
await press('i');
check('I 键无效', (await state()).panel === null);

// 5) → 弹出频道列表（焦点在分组列表），再按 ← 收起
await press('ArrowRight');
let st = await state();
check('→ 弹出频道列表且焦点在分组列表', st.panel === 'zapping' && st.zFocus === 'groups', JSON.stringify(st));
let zVis = await page.evaluate(() => !document.getElementById('zappingMenu').classList.contains('hidden'));
check('频道列表可见', zVis);
await press('ArrowLeft');
st = await state();
check('分组列表中按 ← 收起频道列表', st.panel === null, JSON.stringify(st));

// 6) → 弹出频道列表，→ 进入频道列；频道列再按 → 无动作；← 返回分组；分组再按 ← 收起
await press('ArrowRight');
await press('ArrowRight');
st = await state();
check('分组按 → 进入频道列', st.panel === 'zapping' && st.zFocus === 'channels', JSON.stringify(st));
await press('ArrowRight');
st = await state();
check('频道列按 → 无动作（不关闭）', st.panel === 'zapping' && st.zFocus === 'channels', JSON.stringify(st));
await press('ArrowLeft');
st = await state();
check('频道列按 ← 返回分组列表', st.panel === 'zapping' && st.zFocus === 'groups', JSON.stringify(st));
await press('ArrowLeft');
st = await state();
check('分组列表再按 ← 收起频道列表', st.panel === null, JSON.stringify(st));

// 7) ← 打开节目单；节目单显示时 ← 无动作、→ 才是退出
await press('ArrowLeft');
st = await state();
check('← 打开节目单', st.panel === 'epg', JSON.stringify(st));
await press('ArrowLeft');
st = await state();
check('节目单显示时 ← 无动作（不退出）', st.panel === 'epg', JSON.stringify(st));
await press('ArrowRight');
st = await state();
check('节目单显示时 → 退出节目单', st.panel === null, JSON.stringify(st));

// 8) ↑↓ 换台（未真正播放时也切 currentIndex）
const idx0 = await page.evaluate(() => window.__MP.S.currentIndex);
await press('ArrowDown');
await page.waitForTimeout(300);
const idx1 = await page.evaluate(() => window.__MP.S.currentIndex);
check('↓ 换台', idx1 === (idx0 + 1) % 2 || idx1 !== idx0, `${idx0}->${idx1}`);

// 9) 鼠标右键切换设置
await page.mouse.click(640, 360, { button: 'right' });
await page.waitForTimeout(120);
check('鼠标右键打开设置', (await state()).panel === 'settings', JSON.stringify(await state()));
const floatInfo = await page.evaluate(() => {
  const m = document.getElementById('settingsMenu');
  const r = m.getBoundingClientRect();
  return { floating: m.classList.contains('floating'), left: r.left, top: r.top, right: r.right, bottom: r.bottom, vw: window.innerWidth, vh: window.innerHeight };
});
check('设置菜单跟随鼠标在光标处浮动弹出', floatInfo.floating && floatInfo.left >= 0 && floatInfo.top >= 0 && floatInfo.right <= floatInfo.vw && floatInfo.bottom <= floatInfo.vh && Math.abs(floatInfo.left - (640 + 10)) < 40 && Math.abs(floatInfo.top - (360 + 10)) < 40, JSON.stringify(floatInfo));
// 纯鼠标：悬停在多选项（画面比例）上，自动在设置面板旁展开选项浮层
const scaleRow = await page.evaluate(() => {
  const row = Array.from(document.querySelectorAll('#settingsList .set-item')).find(n => n.querySelector('.s-label').textContent === '画面比例');
  if (!row) return null;
  const r = row.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
});
if (scaleRow) await page.mouse.move(scaleRow.x, scaleRow.y);
await page.waitForTimeout(300);
const hoverFly = await page.evaluate(() => {
  const f = document.getElementById('settingsFlyout');
  const m = document.getElementById('settingsMenu');
  return {
    visible: !f.classList.contains('hidden'),
    title: (f.querySelector('.sub-title') || {}).textContent,
    opts: Array.from(f.querySelectorAll('.sub-item .sub-label')).map(n => n.textContent),
    mainShown: !!document.querySelector('#settingsList .set-item'),
    menuLeft: m.getBoundingClientRect().left,
    flyRight: f.getBoundingClientRect().right,
    flyLeft: f.getBoundingClientRect().left
  };
});
check('悬停在多选项上自动在侧边展开选项浮层', hoverFly.visible && hoverFly.title === '画面比例' && hoverFly.mainShown && hoverFly.opts.length === 6, JSON.stringify(hoverFly));
check('选项浮层展开在设置面板左/右侧（不遮挡面板）', hoverFly.visible && (hoverFly.flyRight <= hoverFly.menuLeft + 1 || hoverFly.flyLeft >= hoverFly.menuLeft), JSON.stringify(hoverFly));
await page.mouse.click(640, 360, { button: 'right' });
await page.waitForTimeout(120);
check('鼠标右键再次关闭设置', (await state()).panel === null, JSON.stringify(await state()));
check('关闭设置时选项浮层一并收起', await page.evaluate(() => document.getElementById('settingsFlyout').classList.contains('hidden')));

// 10) 设置菜单里的「全屏播放」「迷你小窗播放」入口 + 小窗模式 Esc 退出
await page.mouse.click(640, 360, { button: 'right' });
await page.waitForTimeout(120);
const setText = await page.evaluate(() => document.getElementById('settingsList').innerText);
check('设置含「全屏/画中画」', setText.includes('全屏/画中画'), setText);
// 「全屏/画中画」多选项：点开进入下一级列表（未开启/全屏/画中画），再点选「画中画」
await page.evaluate(() => {
  document.body.classList.add('is-fullscreen');
  const items = Array.from(document.querySelectorAll('#settingsList .set-item'));
  const it = items.find(n => n.innerText.includes('全屏/画中画'));
  if (it) it.click();
});
await page.waitForTimeout(120);
const winSub = await page.evaluate(() => ({
  subVisible: !document.getElementById('settingsFlyout').classList.contains('hidden'),
  opts: Array.from(document.querySelectorAll('#settingsFlyout .sub-item .sub-label')).map(n => n.textContent),
  checked: (document.querySelector('#settingsFlyout .sub-item.current .sub-label') || {}).textContent
}));
check('「全屏/画中画」点开侧边三选项浮层', winSub.subVisible && winSub.opts.join(',') === '未开启,全屏,画中画' && winSub.checked === '全屏', JSON.stringify(winSub));
await page.evaluate(() => {
  const opt = Array.from(document.querySelectorAll('#settingsFlyout .sub-item')).find(n => n.innerText.includes('画中画'));
  if (opt) opt.click();
});
await page.waitForTimeout(250);
let stPip = await state();
const pipClass = await page.evaluate(() => document.body.classList.contains('is-pip') && !document.getElementById('pipExit').classList.contains('hidden'));
check('点击「全屏/画中画」：全屏 -> 画中画进入小窗模式', stPip.pip === true && pipClass === true, JSON.stringify(stPip) + ' cls=' + pipClass);
check('小窗模式关闭面板', stPip.panel === null, JSON.stringify(stPip));
await press('Escape');
await page.waitForTimeout(200);
stPip = await state();
const pipClassOff = await page.evaluate(() => document.body.classList.contains('is-pip') || !document.getElementById('pipExit').classList.contains('hidden'));
check('小窗模式按 Esc 退出小窗', stPip.pip === false && pipClassOff === false, JSON.stringify(stPip));

// 11) 回看：信息栏应显示可拖动的进度条（vodControl），拖动后调用 mpv:seek
await page.evaluate(() => {
  const M = window.__MP, S = M.S;
  S.catchup = { startTime: 0, startUnix: 1700000000, endUnix: 1700003600, title: '测试回看' };
  S.isVod = false; S.vodDur = 3600; S.vodCur = 600;
  if (S.pipMode) S.pipMode = false;
  document.body.classList.remove('is-pip');
  M.showOsd();
});
await page.waitForTimeout(100);
let cue = await page.evaluate(() => {
  const vc = document.getElementById('vodControl');
  const seek = document.getElementById('vodSeek');
  return { vodVisible: !vc.classList.contains('hidden'), seekVisible: !!seek && seek.offsetParent !== null, cur: document.getElementById('vodCur').textContent, total: document.getElementById('vodTotal').textContent, fillHidden: document.getElementById('osdProgress').classList.contains('hidden') };
});
check('回看信息栏显示可拖动进度条', cue.vodVisible === true && cue.seekVisible === true && cue.fillHidden === true, JSON.stringify(cue));
check('回看进度条显示时间', cue.cur === '00:10:00' && cue.total === '01:00:00', JSON.stringify(cue));
await page.evaluate(() => {
  const seek = document.getElementById('vodSeek');
  seek.value = '500';
  seek.dispatchEvent(new Event('input', { bubbles: true }));
  seek.dispatchEvent(new Event('change', { bubbles: true }));
});
await page.waitForTimeout(150);
const seekCall = await page.evaluate(() => (window.__calls || []).filter(c => c.name === 'mpv:seek').pop());
check('回看拖动进度条触发 mpv:seek(1800)', !!seekCall && Math.abs(Number(seekCall.args[0]) - 1800) < 1, JSON.stringify(seekCall));
// 回看中 ←/→ 也能快退/快进
await page.evaluate(() => { window.__calls = []; });
await press('ArrowRight');
await page.waitForTimeout(250);
const seekCall2 = await page.evaluate(() => (window.__calls || []).filter(c => c.name === 'mpv:seek').length);
check('回看信息栏显示时 → 快进', seekCall2 > 0, 'seekCalls=' + seekCall2);

// 11b) OSD 按钮位置：「频道」「节目单」在频道名/线路之后；回看时「节目单」后多一个「返回直播」按钮
let osdOrder = await page.evaluate(() => {
  const line = document.getElementById('osdLineInfo');
  const a = line.nextElementSibling, b = a && a.nextElementSibling, c = b && b.nextElementSibling;
  return {
    afterLine: [a && a.id, b && b.id, c && c.id],
    liveBtnHiddenInCatchup: document.getElementById('btnOsdLive').classList.contains('hidden')
  };
});
check('「频道」「节目单」紧跟频道名/线路后面', osdOrder.afterLine[0] === 'btnOsdChannels' && osdOrder.afterLine[1] === 'btnOsdEpg', JSON.stringify(osdOrder));
check('回看时「节目单」后显示「返回直播」按钮', osdOrder.afterLine[2] === 'btnOsdLive' && osdOrder.liveBtnHiddenInCatchup === false, JSON.stringify(osdOrder));
// 直播状态不应显示「返回直播」
await page.evaluate(() => {
  const M = window.__MP, S = M.S;
  const keep = S.catchup; S.catchup = null; M.showOsd(); S.catchup = keep;
});
check('直播时隐藏「返回直播」按钮', await page.evaluate(() => document.getElementById('btnOsdLive').classList.contains('hidden')) === true);
// 回到回看状态，点「返回直播」→ 清掉回看并重新播放直播（调用 mpv:play）
await page.evaluate(() => {
  const M = window.__MP, S = M.S;
  S.catchup = { startTime: 0, startUnix: 1700000000, endUnix: 1700003600, title: '测试回看' };
  S.isVod = false; S.vodDur = 3600; S.vodCur = 600;
  window.__calls = [];
  M.showOsd();
});
await page.waitForTimeout(100);
check('回看时「返回直播」按钮可见', await page.evaluate(() => !document.getElementById('btnOsdLive').classList.contains('hidden')) === true);
await page.evaluate(() => document.getElementById('btnOsdLive').click());
await page.waitForTimeout(300);
const liveBack = await page.evaluate(() => ({ catchup: window.__MP.S.catchup, plays: (window.__calls || []).filter(c => c.name === 'mpv:play').length, hidden: document.getElementById('btnOsdLive').classList.contains('hidden') }));
check('点击「返回直播」回到直播', liveBack.catchup === null && liveBack.plays > 0 && liveBack.hidden === true, JSON.stringify(liveBack));

// 12) 纯鼠标：边缘热区呼出/离开 2 秒自动收起/点外部关闭 · OSD 按钮 · 滚轮换台/快进
await page.evaluate(() => {
  const M = window.__MP, S = M.S;
  S.catchup = null; S.isVod = false; S.vodDur = 0; S.vodCur = 0;
  M.hideOsd();
  document.querySelectorAll('.panel').forEach(n => n.classList.add('hidden'));
  S.activePanel = null; S.pipMode = false; document.body.classList.remove('is-pip', 'is-fullscreen');
  S.currentIndex = 0; S.currentChannelId = 101;
  window.__calls = [];
});
await page.mouse.move(500, 300);
await page.mouse.move(5, 300); // 屏幕左边缘
await page.waitForTimeout(200);
check('鼠标移到屏幕左边缘呼出频道列表', (await state()).panel === 'zapping', JSON.stringify(await state()));
await page.mouse.move(160, 300); // 移入面板
await page.waitForTimeout(2300);
check('鼠标在面板内不自动收起', (await state()).panel === 'zapping', JSON.stringify(await state()));
await page.mouse.move(900, 300); // 离开面板
await page.waitForTimeout(900);
check('离开面板 <2 秒不收起', (await state()).panel === 'zapping', JSON.stringify(await state()));
await page.waitForTimeout(1500);
check('鼠标离开面板 2 秒自动收起', (await state()).panel === null, JSON.stringify(await state()));
// 全屏下同样生效：右边缘呼出节目单，再移到左边缘换成频道列表
await page.evaluate(() => { document.body.classList.add('is-fullscreen'); });
await page.mouse.move(700, 300);
await page.mouse.move(1274, 300);
await page.waitForTimeout(200);
check('全屏下鼠标移到右边缘呼出节目单', (await state()).panel === 'epg', JSON.stringify(await state()));
await page.mouse.move(700, 300);
await page.mouse.move(5, 300);
await page.waitForTimeout(200);
check('节目单打开时移到左边缘切换为频道列表', (await state()).panel === 'zapping', JSON.stringify(await state()));
await page.mouse.click(1000, 300); // 点面板外的视频区域
await page.waitForTimeout(150);
check('点击面板外视频区域收起面板', (await state()).panel === null, JSON.stringify(await state()));
await page.evaluate(() => { document.body.classList.remove('is-fullscreen'); });
// OSD 里的「频道」「节目单」按钮
await page.evaluate(() => window.__MP.showOsd());
await page.evaluate(() => document.getElementById('btnOsdChannels').click());
await page.waitForTimeout(100);
check('OSD「频道」按钮打开频道列表', (await state()).panel === 'zapping', JSON.stringify(await state()));
await page.evaluate(() => document.getElementById('btnOsdChannels').click());
await page.waitForTimeout(100);
check('再点 OSD「频道」按钮收起频道列表', (await state()).panel === null, JSON.stringify(await state()));
await page.evaluate(() => document.getElementById('btnOsdEpg').click());
await page.waitForTimeout(100);
check('OSD「节目单」按钮打开节目单', (await state()).panel === 'epg', JSON.stringify(await state()));
await page.evaluate(() => window.__MP.hideOsd());
await page.mouse.click(500, 300);
await page.waitForTimeout(100);
// 滚轮换台（直播）：向下滚=下一台，向上滚=上一台
await page.evaluate(() => { const S = window.__MP.S; S.currentIndex = 0; S.currentChannelId = 101; S.activePanel = null; window.__calls = []; });
await page.mouse.move(640, 300);
await page.mouse.wheel(0, 120);
await page.waitForTimeout(300);
check('滚轮向下=下一台', (await state()).idx === 1, JSON.stringify(await state()));
await page.waitForTimeout(450);
await page.mouse.wheel(0, -120);
await page.waitForTimeout(300);
check('滚轮向上=上一台', (await state()).idx === 0, JSON.stringify(await state()));
// 滚轮在回看/点播时 = 快退/快进 10 秒
await page.evaluate(() => {
  const M = window.__MP, S = M.S;
  S.catchup = { startTime: 0, startUnix: 1700000000, endUnix: 1700003600, title: '测试回看' };
  S.isVod = false; S.vodDur = 3600; S.vodCur = 600; window.__calls = [];
  M.showOsd();
});
await page.mouse.wheel(0, -120); // 向上滚
await page.waitForTimeout(250);
const wSeek1 = await page.evaluate(() => (window.__calls || []).filter(c => c.name === 'mpv:seek').pop());
check('回看时滚轮向上=快进 10 秒', !!wSeek1 && Math.abs(Number(wSeek1.args[0]) - 610) < 1, JSON.stringify(wSeek1));
await page.waitForTimeout(400);
await page.mouse.wheel(0, 120); // 向下滚
await page.waitForTimeout(250);
const wSeek2 = await page.evaluate(() => (window.__calls || []).filter(c => c.name === 'mpv:seek').pop());
check('回看时滚轮向下=快退 10 秒', !!wSeek2 && Math.abs(Number(wSeek2.args[0]) - 600) < 1, JSON.stringify(wSeek2));

console.log(results.join('\n'));
console.log('DONE failed=' + results.filter(r => r.startsWith('FAIL')).length);
await browser.close();