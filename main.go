// MediaPlayer Windows 客户端 —— Go 外壳（Win32 + WebView2 + mpv）
//
// 对应 Electron 版：
//   - 窗口：Win32 主窗口（原生边框、图标）承载 mpv 的 --wid 画面；WebView2 透明叠加层承载全部 UI（OSD/面板/设置）
//   - 播放核心：随包附带的 mpv.exe（libmpv 内核），通过 JSON IPC（Windows 命名管道）控制
//   - 认证 / 心跳 / 频道 / 配置等业务逻辑运行在 WebView2 页面内（web/host.js，定义 window.mp），
//     宿主只提供配置文件读写、二维码、局域网配置页、窗口与 mpv 能力
package main

import (
	"os"
	"path/filepath"
)

var globalHost *Host

func main() {
	// 工作目录切到 exe 所在目录，避免相对路径受快捷方式起始位置影响
	if exe, err := os.Executable(); err == nil {
		_ = os.Chdir(filepath.Dir(exe))
	}
	run()
}
