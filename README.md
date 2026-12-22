# MediaPlayer for Windows 10/11 (x64) — Go + WebView2 外壳版

基于 [kuai410022283/mediaplayer](https://github.com/kuai410022283/mediaplayer) Android TV 客户端移植的 Windows 桌面播放客户端。
外壳是 **Go + 系统自带 WebView2**，**mpv 内核不做任何修改**（随包附带官方 Windows 版 mpv.exe）；界面在保留原客户端深蓝 + 青绿配色的基础上，针对桌面使用做了圆角毛玻璃悬浮面板、鼠标/键盘双操作等增强。

- **播放核心**：`resources/mpv/mpv.exe`（zhongfly/mpv-winbuild 官方构建），由 `MediaPlayer.exe` 通过 mpv JSON IPC（命名管道）控制，`--wid=<HWND>` 内嵌到窗口客户区
- **界面层**：`MediaPlayer.exe` 内嵌全部网页资源（HTML/CSS/JS，运行时解压到 `%APPDATA%\MediaPlayer\web\`），用 Win10/11 自带的 WebView2 Runtime 透明叠加在 mpv 画面之上（不打包 Chromium）
- **界面风格**：频道列表 / 节目单 / 设置菜单 / 信息栏 / 弹窗统一为悬浮圆角毛玻璃面板（深蓝底 + 青绿 `#00D4AA` 强调色），设置菜单紧凑排布
- **版本号**：从 v1.0.0 起，每次推送构建时由 GitHub Actions 自动把补丁位 +1（v1.0.1 → v1.0.2 …），实际版本以 Releases 最新 tag 为准

## 使用

在 Releases 下载最新的 `MediaPlayer.vX.Y.Z.zip`（例如 `MediaPlayer.v1.0.9.zip`），解压得到 **`MediaPlayer`** 文件夹（不带任何版本/平台后缀），双击里面的 **`MediaPlayer.exe`** 即可（便携版，无需安装；请确认解压后 `resources\mpv\mpv.exe` 与 exe 在同一目录下）。

- 运行要求：Windows 10 1809+ 或 Windows 11 x64；系统需有 **Microsoft Edge WebView2 Runtime**（Win11 与绝大多数打过更新的 Win10 已自带；缺失时启动会弹窗提示，装微软官方 Evergreen Runtime 即可）。
- 配置文件：`%APPDATA%\MediaPlayer\config.json`（可用环境变量 `MP_CONFIG_DIR` 改目录）。从 Electron 版换过来无需重新配置。
- 首次启动没有配置服务器时会显示「所有服务器均无法连接… + 扫码配置服务器二维码 + 直接输入服务器地址」的认证页：
  - 点 **「直接输入服务器地址」**，填入服务器地址（如 `192.168.1.10:9527` 或完整 `http://…`），按回车确认即可；如服务器要求授权码，按提示一并填入。
  - 或者手机扫码/浏览器打开页面右侧显示的 `http://<本机IP>:9528/` 局域网配置页，在手机上填好服务器地址保存，客户端会自动切换并重新认证。
  - 服务器后台审批通过后自动进入频道界面并开始播放。
  - 认证页上也可以**鼠标右键**打开设置菜单（例如修改服务器地址、查看日志等）。
  - 认证页底部点 **「使用 M3U 播放列表」**，可直接选择本地 `.m3u/.m3u8` 文件或粘贴 `http(s)://` 订阅链接播放（不依赖服务器），详见下文。

## M3U 播放列表模式（本地文件 / 订阅链接）

不想连服务器，或只想直接看自己的 IPTV 源时，可以用 M3U 模式：

- **入口一**：认证页底部的「使用 M3U 播放列表」；**入口二**：任意界面右键打开设置菜单 →「网络」分组 →「M3U 播放列表」。
- 在弹出的对话框里可以点**「选择本地文件」**挑一个 `.m3u/.m3u8/.txt` 文件，也可以直接粘贴 `http://` / `https://` 订阅地址，点「确定」或按回车立即加载。
- 解析规则：`#EXTINF` 行读取频道名、`tvg-logo`、`group-title`（也支持 `#EXTGRP`），其后的流地址支持 `http/https/rtmp/rtsp/rtp/udp/mms/file` 协议；按 `group-title` 自动生成分组。
- M3U 模式会**自动记住上次的源**并写入 `config.json` 的 `m3uSource` 字段，下次启动直接加载该源，不再走服务器认证；想切回服务器模式，在 M3U 对话框（或设置菜单）里点「切回服务器模式」，或直接配置服务器地址即可。
- **节目单**：自动读取 m3u 头部 `x-tvg-url` / `url-tvg`（可用逗号或竖线分隔多个地址，支持 `.xml` 与 `.xml.gz`），按书写顺序作为回退源：先在第一个源里按 `tvg-id`（其次频道名）匹配，匹配不到再到第二个源找，依次类推，找到即用。节目单面板与信息栏会显示当前/下一节目及进度。
- **回看**：所有频道默认支持回看（`tvg-rec="0"` 除外）。有 `catchup` / `catchup-source` 时按模板（`${start}` `${end}` `${utc}` `${lutc}` `${duration}`，兼容 `{}` 写法及 `${(b)yyyyMMddHHmmss}`）或类型（`append/default/shift/flussonic/xc`）生成；没有写任何回看属性的公共直播源也会自动探测常见时移格式——华为/ZTE 平台（路径含 `/PLTV/`、`/TVOD/`，国内运营商源常见）使用在原地址后追加 `&playseek=YYYYMMDDHHMMSS-YYYYMMDDHHMMSS`（本地时间），其次尝试 Xtream timeshift、Flussonic `archive-…`、`?utc=…&lutc=…` 等候选地址，播放失败会自动换下一个候选，全部失败才提示并返回直播。
- 节目单面板按日期分组（昨天 / 今天 / 明天 + 具体日期星期），打开或加载完成后自动把正在播放的节目滚动到竖向正中；频道列表在节目单加载后也会显示每个频道「正在播放」的节目名与进度条。
- 换台、滚轮换台、数字键选台、线路/音轨/字幕、信息栏和迷你小窗等本地功能均正常可用。

## 按键与鼠标

| 场景 | 按键 | 功能 |
| --- | --- | --- |
| 无面板 | 空格 | 播放 / 停止（停止后再按恢复播放） |
| 无面板 | 回车 | 显示 / 刷新信息栏 |
| 无面板 | ↑ / ↓ | 上一个 / 下一个频道（可在设置中反转） |
| 无面板 | ← | 打开节目单（显示在屏幕右侧）；点播/回看且信息栏显示时倒退 |
| 无面板 | → | 弹出频道列表（焦点在分组列表） |
| 无面板 | 数字键 0–9 | 输入频道号换台（1.5 秒内连续输入组成多位数，如 12 → 012 频道） |
| 频道列表 · 分组列表 | → / ← | → 进入频道列；← 收起频道列表 |
| 频道列表 · 频道列 | → / ← | → 无动作；← 返回分组列表 |
| 频道列表 | 回车 / 空格 | 分组 → 进频道列；频道 → 播放并关闭 |
| 节目单 | ↑ / ↓ · 回车 / 空格 | 移动焦点 · 选中节目（回看） |
| 节目单 | → / ← | → 退出节目单；← 无动作 |
| 设置菜单 · 主列表 | ↑ / ↓ · 回车 / 空格 | 移动焦点 · 打开当前项的选项浮层 / 执行动作 |
| 设置菜单 · 主列表 | ← / → | 滑块项：减 / 加；多选项 → 展开选项浮层；← 关闭设置 |
| 设置菜单 · 选项浮层 | ↑ / ↓ · 回车 / 空格 | 在选项间移动 · 选中生效并收起浮层 |
| 设置菜单 · 选项浮层 | ← / Esc | 收起浮层，回到主列表（不关闭设置） |
| 任意 | Esc / Backspace | 关闭当前面板 / 浮层；全屏时退出全屏 |
| 鼠标左键单击画面 | | 显示信息栏；点播/回看时若信息栏已显示则切换暂停/播放 |
| 鼠标右键单击 | | 在光标处弹出 / 收起设置菜单（面板跟随鼠标浮动，贴边自动翻转） |
| 设置菜单 | 鼠标悬停 | 悬停在多选项（画面比例、解码模式、全屏/画中画等）上，自动在面板右侧/左侧展开选项浮层；移开自动收起 |
| 设置菜单 · 选项浮层 | 鼠标单击选项 | 立即生效，主列表数值同步刷新，浮层收起 |
| 鼠标移到屏幕左/右边缘 | | 滑出频道列表 / 节目单（鼠标移入保持，离开面板 2 秒自动收起） |
| 信息栏「频道」「节目单」按钮 | 鼠标单击 | 打开/收起对应面板（信息栏上还有「线路」「音轨」「字幕」与回看时的「返回直播」） |
| 信息栏（回看/点播） | 鼠标拖动进度条 | 拖动调整播放进度 |
| 无面板 · 直播 | 鼠标滚轮上/下 | 上一台 / 下一台 |
| 无面板 · 回看/点播 | 鼠标滚轮上/下 | 快进 10 秒 / 快退 10 秒 |
| F11 或双击画面 | | 切换全屏（迷你小窗中双击画面 = 退出小窗） |
| 迷你小窗 | 鼠标拖动四边 / 四角 | 手动调整小窗大小（最小 320×180；双击标题栏不会最大化） |
| 迷你小窗 | Esc / 双击画面 / 右下角「退出小窗」 | 退出小窗，恢复原窗口 |
| 设置 → 播放与画面 | 全屏/画中画 | 在「未开启 / 全屏 / 画中画」三个状态间选择进入或退出全屏、迷你小窗 |

窗口自带原生标题栏与图标（灰白标题栏、深色字体，与安卓客户端同款蓝底播放图标），支持最小化 / 最大化 / 拖动缩放。频道列表、节目单、设置、信息栏在窗口模式和全屏下都按当前窗口尺寸布局。

## 自动构建与发布（GitHub Actions）

推送到 `main` 或 `master` 分支（或手动触发 workflow）后，`.github/workflows/build-windows.yml` 会：

1. 读取现有 Release / git tag 中最大的 `vX.Y.Z`，补丁位 +1；
2. 用 `scripts/bump_version.py` 同步改写 `config.go`、`versioninfo.json`、`scripts/build-win.sh`、`web/host.js` 里的版本号；
3. 在 `windows-latest` 上用 Go + goversioninfo 构建 `MediaPlayer.exe`，用 `scripts/make_zip.py` 打成 `MediaPlayer.<版本>.zip`（解压根目录仍为不带版本号的 `MediaPlayer/`）；
4. 提交 `chore: release vX.Y.Z [skip ci]`、打 tag，并把 `MediaPlayer.<版本>.zip` 作为附件发布到对应 Release。

Releases 里的 `Source code (zip)` / `Source code (tar.gz)` 是 GitHub 自动附带的源码快照，播放器成品请下载 Assets 里的 `MediaPlayer.vX.Y.Z.zip`。

## 项目结构

```
MediaPlayer-Windows/
├── main.go              入口：run()
├── config.go            config.json 读写（%APPDATA%\MediaPlayer，兼容 Electron 版字段）
├── bridge.go            Host：页面 ↔ Go 的 RPC 分发（config/qr/mpv/window/app/http:request）；logLine 写 shell.log
├── mpvctl.go            mpv 进程控制：JSON IPC 指令、属性、事件、超时诊断
├── ipc_windows.go       Windows 命名管道客户端（重叠 I/O，FILE_FLAG_OVERLAPPED）
├── ipc_other.go         非 Windows 的 Unix socket 客户端
├── mpvhost.go           mpv 生命周期、播放参数、事件与状态、音量/亮度/比例/音轨/字幕映射、stderr 写日志
├── lanconfig.go         局域网配置页（9528–9537），POST /save 反向调用页面 JS 的 lanSave 完成解析
├── platform_windows.go  Win32 主窗口 + WebView2 透明叠加 + Z 序维护 + 看门狗 + MessageBox + 全屏/画中画（小窗可拖拽调整大小）+ 关于 + 内嵌 web
├── platform_other.go    非 Windows 的无界面联调入口（stdin/stdout JSON 协议）
├── filedlg_windows.go    Windows 原生「打开文件」对话框（M3U 本地文件选择，comdlg32）
├── filedlg_other.go      非 Windows 的文件对话框桩
├── assets/              icon.ico（应用图标与 exe 资源）、app.manifest（DPI 感知）
├── web/                 页面层
│   ├── index.html       页面结构与面板
│   ├── styles.css       界面样式（圆角毛玻璃面板、紧凑设置菜单、选项浮层、OSD 等）
│   ├── renderer.js      界面交互：面板/键鼠/设置菜单（跟随鼠标、悬停侧边选项浮层）/信息栏/回看进度条
│   ├── player.js        播放器逻辑
│   └── host.js          页面侧宿主：实现 window.mp，并承载认证/心跳/频道记忆/LRU 等业务逻辑
├── scripts/
│   ├── build-win.sh     本地构建 + 打包脚本
│   ├── bump_version.py  CI 版本号同步脚本
│   ├── make_zip.py      打包 MediaPlayer.zip
│   ├── host-test.mjs    host.js 逻辑测试（Node）
│   └── ui-test-r6.mjs   页面交互测试（Playwright，覆盖设置菜单/键位/回看/小窗等）
├── .github/workflows/build-windows.yml  自动构建、版本递增与 Release 发布
└── dist/                打包输出 zip
```