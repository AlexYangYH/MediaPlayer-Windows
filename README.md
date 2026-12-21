# MediaPlayer for Windows 10/11 (x64) — Go + WebView2 外壳版（v1.0.0）

基于 [kuai410022283/mediaplayer](https://github.com/kuai410022283/mediaplayer) Android TV 客户端移植的 Windows 桌面播放客户端。
界面、交互与原客户端一致；外壳是 **Go + 系统自带 WebView2**，**mpv 内核不做任何修改**（随包附带官方 Windows 版 mpv.exe）。

- **播放核心**：`resources/mpv/mpv.exe`（约 124 MB，zhongfly/mpv-winbuild 官方构建），由 `MediaPlayer.exe` 通过 mpv JSON IPC（命名管道）控制，`--wid=<HWND>` 内嵌到窗口客户区
- **界面层**：`MediaPlayer.exe` 内嵌全部网页资源（HTML/CSS/JS，运行时解压到 `%APPDATA%\MediaPlayer\web\`），用 Win10/11 自带的 WebView2 Runtime 透明叠加在 mpv 画面之上（不打包 Chromium）
- 包体：exe 7.9 MB + mpv.exe 124 MB，zip **52.7 MB**（Electron 版为 158 MB，与 EplayerX 的 54 MB 同一量级）

## 使用

解压 `MediaPlayer.zip`，得到 **`MediaPlayer`** 文件夹（不带任何版本/平台后缀），双击里面的 **`MediaPlayer.exe`** 即可（便携版，无需安装；请确认解压后 `resources\mpv\mpv.exe` 与 exe 在同一目录下）。软件版本显示为 **v1.0.0**。

- 运行要求：Windows 10 1809+ 或 Windows 11 x64；系统需有 **Microsoft Edge WebView2 Runtime**（Win11 与绝大多数打过更新的 Win10 已自带；缺失时启动会弹窗提示，装微软官方 Evergreen Runtime 即可）。
- 配置文件：`%APPDATA%\MediaPlayer\config.json`（可用环境变量 `MP_CONFIG_DIR` 改目录）。从 Electron 版换过来无需重新配置。
- 首次启动没有配置服务器时会显示「所有服务器均无法连接… + 扫码配置服务器二维码 + 直接输入服务器地址」的认证页：
  - 点 **「直接输入服务器地址」**，填入服务器地址（如 `192.168.1.10:9527` 或完整 `http://…`），按回车确认即可；如服务器要求授权码，按提示一并填入。
  - 或者手机扫码/浏览器打开页面右侧显示的 `http://<本机IP>:9528/` 局域网配置页，在手机上填好服务器地址保存，客户端会自动切换并重新认证。
  - 服务器后台审批通过后自动进入频道界面并开始播放。


## 按键与鼠标

| 场景 | 按键 | 功能 |
| --- | --- | --- |
| 无面板 | 空格 | 显示信息栏（点播/回看时切换暂停/播放） |
| 无面板 | ↑ / ↓ | 上一个 / 下一个频道（可在设置中反转） |
| 无面板 | ← | 打开节目单（显示在屏幕右侧）；点播/回看且信息栏显示时倒退 |
| 无面板 | → | 弹出频道列表（焦点在分组列表） |
| 频道列表 · 分组列表 | → / ← | → 进入频道列；← 收起频道列表 |
| 频道列表 · 频道列 | → / ← | → 无动作；← 返回分组列表 |
| 频道列表 | 回车 / 空格 | 分组 → 进频道列；频道 → 播放并关闭 |
| 节目单 | ↑ / ↓ · 回车 / 空格 | 移动焦点 · 选中节目（回看） |
| 节目单 | → / ← | → 退出节目单；← 无动作 |
| 任意 | Esc / Backspace | 关闭当前面板；全屏时退出全屏 |
| 鼠标左键单击 | | 显示信息栏；点播/回看时切换暂停/播放 |
| 鼠标右键单击 | | 弹出 / 收起设置菜单 |
| 鼠标移到屏幕左/右边缘 | | 滑出频道列表 / 节目单（离开 2 秒自动收起） |
| 信息栏「频道」「节目单」按钮 | 鼠标单击 | 打开/收起对应面板 |
| 无面板 · 直播 | 鼠标滚轮上/下 | 上一台 / 下一台 |
| 无面板 · 回看/点播 | 鼠标滚轮上/下 | 快进 10 秒 / 快退 10 秒 |
| 信息栏（点播/回看） | 鼠标拖动进度条 | 拖动调整播放进度 |
| 鼠标点击信息栏线路标识 | | 切换线路 |
| F11 或双击 | | 切换全屏 |
| 无面板 | 数字键 0–9 | 输入频道号换台（1.5 秒内连续输入组成多位数，如 12 → 012 频道） |
| 迷你小窗 | Esc / 双击画面 | 退出小窗，恢复原窗口 |
| 迷你小窗 | 右下角「退出小窗」按钮 | 退出小窗 |
| 设置 → 窗口 | 全屏播放 / 迷你小窗播放 | 一键进入或退出全屏 / 迷你小窗 |

窗口自带原生标题栏与图标（与安卓客户端相同的蓝底播放图标），支持最小化 / 最大化 / 拖动缩放。

```
mediaplayer-windows-go/
├── main.go              入口：run()
├── config.go            config.json 读写（%APPDATA%\MediaPlayer，兼容 Electron 版字段）
├── bridge.go            Host：页面 ↔ Go 的 RPC 分发（config/qr/mpv/window/app/http:request）；logLine 写 shell.log
├── mpvctl.go            mpv 进程控制：JSON IPC 指令、属性、事件、超时诊断
├── ipc_windows.go       Windows 命名管道客户端（重叠 I/O，FILE_FLAG_OVERLAPPED）
├── ipc_other.go         非 Windows 的 Unix socket 客户端
├── mpvhost.go           mpv 生命周期、播放参数、事件与状态、音量/亮度/比例/音轨/字幕映射、stderr 写日志
├── lanconfig.go         局域网配置页（9528–9537），POST /save 反向调用页面 JS 的 lanSave 完成解析
├── platform_windows.go  Win32 主窗口 + WebView2 透明叠加 + Z 序维护 + 看门狗 + MessageBox + 画中画/全屏/开机自启/关于 + 内嵌 web
├── platform_other.go    非 Windows 的无界面联调入口（stdin/stdout JSON 协议）
├── assets/              icon.ico（应用图标与 exe 资源）、app.manifest（DPI 感知）
├── web/                 页面层（index/styles/renderer/player 与原客户端一致）
│   └── host.js          页面侧宿主：实现 window.mp，并承载认证/心跳/频道记忆/LRU 等业务逻辑
├── scripts/build-win.sh 交叉编译 + 打包脚本
├── scripts/host-test.mjs  host.js 逻辑测试（Node）
└── dist/                打包输出 zip
```

