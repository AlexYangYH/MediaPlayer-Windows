//go:build windows

package main

import (
	"embed"
	"fmt"
	"io/fs"
	"log"
	"math"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"github.com/jchv/go-webview2/pkg/edge"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

//go:embed web
var webFS embed.FS

var (
	user32   = windows.NewLazySystemDLL("user32.dll")
	kernel32 = windows.NewLazySystemDLL("kernel32.dll")
	shell32  = windows.NewLazySystemDLL("shell32.dll")
	gdi32    = windows.NewLazySystemDLL("gdi32.dll")
	ntdll    = windows.NewLazySystemDLL("ntdll.dll")
	dwmapi   = windows.NewLazySystemDLL("dwmapi.dll")

	pRegisterClassExW              = user32.NewProc("RegisterClassExW")
	pCreateWindowExW               = user32.NewProc("CreateWindowExW")
	pDefWindowProcW                = user32.NewProc("DefWindowProcW")
	pShowWindow                    = user32.NewProc("ShowWindow")
	pUpdateWindow                  = user32.NewProc("UpdateWindow")
	pGetMessageW                   = user32.NewProc("GetMessageW")
	pTranslateMessage              = user32.NewProc("TranslateMessage")
	pDispatchMessageW              = user32.NewProc("DispatchMessageW")
	pPostMessageW                  = user32.NewProc("PostMessageW")
	pPostQuitMessage               = user32.NewProc("PostQuitMessage")
	pDestroyWindow                 = user32.NewProc("DestroyWindow")
	pSetWindowPos                  = user32.NewProc("SetWindowPos")
	pGetClientRect                 = user32.NewProc("GetClientRect")
	pGetWindowRect                 = user32.NewProc("GetWindowRect")
	pGetWindowLongPtrW             = user32.NewProc("GetWindowLongPtrW")
	pSetWindowLongPtrW             = user32.NewProc("SetWindowLongPtrW")
	pGetWindowThreadPID            = user32.NewProc("GetWindowThreadProcessId")
	pIsWindowVisible               = user32.NewProc("IsWindowVisible")
	pIsIconic                      = user32.NewProc("IsIconic")
	pIsZoomed                      = user32.NewProc("IsZoomed")
	pSetForegroundWindow           = user32.NewProc("SetForegroundWindow")
	pFindWindowW                   = user32.NewProc("FindWindowW")
	pLoadImageW                    = user32.NewProc("LoadImageW")
	pLoadCursorW                   = user32.NewProc("LoadCursorW")
	pMonitorFromWindow             = user32.NewProc("MonitorFromWindow")
	pGetMonitorInfoW               = user32.NewProc("GetMonitorInfoW")
	pEnumChildWindows              = user32.NewProc("EnumChildWindows")
	pGetClassNameW                 = user32.NewProc("GetClassNameW")
	pSetProcessDPIAware            = user32.NewProc("SetProcessDPIAware")
	pSetProcessDpiAwarenessContext = user32.NewProc("SetProcessDpiAwarenessContext")
	pGetWindowPlacement            = user32.NewProc("GetWindowPlacement")
	pSetWindowPlacement            = user32.NewProc("SetWindowPlacement")
	pSystemParametersInfoW         = user32.NewProc("SystemParametersInfoW")
	pBeginPaint                    = user32.NewProc("BeginPaint")
	pEndPaint                      = user32.NewProc("EndPaint")
	pFillRect                      = user32.NewProc("FillRect")
	pDrawTextW                     = user32.NewProc("DrawTextW")
	pInvalidateRect                = user32.NewProc("InvalidateRect")
	pCreateFontW                   = gdi32.NewProc("CreateFontW")
	pSelectObject                  = gdi32.NewProc("SelectObject")
	pSetTextColor                  = gdi32.NewProc("SetTextColor")
	pSetBkMode                     = gdi32.NewProc("SetBkMode")

	pCreateWindowExWW      = pCreateWindowExW
	pGetModuleHandleW      = kernel32.NewProc("GetModuleHandleW")
	pCreateMutexW          = kernel32.NewProc("CreateMutexW")
	pCreateSolidBrush      = gdi32.NewProc("CreateSolidBrush")
	pRtlGetVersion         = ntdll.NewProc("RtlGetVersion")
	pShellExecuteW         = shell32.NewProc("ShellExecuteW")
	pDwmSetWindowAttribute = dwmapi.NewProc("DwmSetWindowAttribute")
	pMessageBoxW           = user32.NewProc("MessageBoxW")
	pSetWindowTextW        = user32.NewProc("SetWindowTextW")
	pEnumChildWindowsCb    = pEnumChildWindows
	pGetWindowTextW        = user32.NewProc("GetWindowTextW")
	pGetWindowTextLengthW  = user32.NewProc("GetWindowTextLengthW")
)

const (
	wsOverlappedWindow = 0x00CF0000
	wsClipChildren     = 0x02000000
	wsPopup            = 0x80000000
	wsVisible          = 0x10000000
	wsThickFrame       = 0x00040000
	wsMaximizeBox      = 0x00010000
	wsMinimizeBox      = 0x00020000
	wsCaption          = 0x00C00000
	wsSysMenu          = 0x00080000

	wmDestroy          = 0x0002
	wmPaint            = 0x000F
	wmEraseBkgnd       = 0x0014
	wmMove             = 0x0003
	wmSize             = 0x0005
	wmActivate         = 0x0006
	wmSetFocus         = 0x0007
	wmClose            = 0x0010
	wmGetMinMaxInfo    = 0x0024
	wmWindowPosChanged = 0x0047
	wmDisplayChange    = 0x007E
	wmSysCommand       = 0x0112
	wmSetText          = 0x000C
	wmDPIChanged       = 0x02E0
	wmNCLButtonDblClk  = 0x00A3
	wmApp              = 0x8000
	wmAppEval          = wmApp + 1
	wmAppClose         = wmApp + 2
	wmAppTransp        = wmApp + 3
	wmAppHealth        = wmApp + 4
	wmAppFsToggle      = wmApp + 5
	wmAppGeomCheck     = wmApp + 6
	wmAppPipEnter      = wmApp + 7
	wmAppPipExit       = wmApp + 8
	wmAppAspectFit     = wmApp + 9

	scMinimize = 0xF020

	swHide    = 0
	swShow    = 5
	swRestore = 9

	hwndTop        = 0
	hwndBottom     = 1
	hwndTopmost    = ^uintptr(0) // -1
	hwndNotTopmost = ^uintptr(1) // -2

	swpNoSize         = 0x0001
	swpNoMove         = 0x0002
	swpNoZOrder       = 0x0004
	swpNoActivate     = 0x0010
	swpFrameChanged   = 0x0020
	swpShowWindow     = 0x0040
	swpAsyncWindowPos = 0x4000

	gwlpStyle = ^uintptr(15) // -16

	monitorDefaultToNearest = 2

	dtCenter       = 0x00000001
	dtVCenter      = 0x00000004
	dtSingleLine   = 0x00000020
	dtNoPrefix     = 0x00000800
	bkTransparent  = 1
	spiGetWorkArea = 0x0030
	imageIcon      = 1
	lrDefaultSize  = 0x40
	lrShared       = 0x8000
	swShowNormal   = 1
)

type wndClassExW struct {
	cbSize        uint32
	style         uint32
	lpfnWndProc   uintptr
	cbClsExtra    int32
	cbWndExtra    int32
	hInstance     uintptr
	hIcon         uintptr
	hCursor       uintptr
	hbrBackground uintptr
	lpszMenuName  *uint16
	lpszClassName *uint16
	hIconSm       uintptr
}

type minMaxInfo struct {
	ptReserved    point
	ptMaxSize     point
	ptMaxPosition point
	ptMinTrack    point
	ptMaxTrack    point
}

type point struct{ x, y int32 }

type winMsg struct {
	hwnd     uintptr
	message  uint32
	wParam   uintptr
	lParam   uintptr
	time     uint32
	pt       point
	lPrivate uint32
}

type winRect struct{ left, top, right, bottom int32 }

func (r winRect) width() int32  { return r.right - r.left }
func (r winRect) height() int32 { return r.bottom - r.top }

type paintStruct struct {
	hdc         uintptr
	fErase      int32
	rcPaint     winRect
	fRestore    int32
	fIncUpdate  int32
	rgbReserved [32]byte
}

type windowPlacement struct {
	length   uint32
	flags    uint32
	showCmd  uint32
	ptMin    point
	ptMax    point
	rcNormal winRect
}

const className = "MediaPlayerGoShellWindow"

// winUI 实现 UI 接口：Win32 主窗口 + WebView2 透明 UI 层。
type winUI struct {
	hwnd  uintptr
	hinst uintptr
	chrom *edge.Chromium
	ctrl  *edge.ICoreWebView2Controller
	uiTID uint32
	icon  uintptr
	brush uintptr

	evalMu    sync.Mutex
	evalQueue []string

	mpvW          atomic.Int32 // mpv 子窗口应铺满的目标尺寸（物理像素），由 lowerMpvChild 的回调实时读取
	mpvH          atomic.Int32
	boundsLogNano atomic.Int64 // ensureGeometry 修正日志节流（避免看门狗刷屏）
	fsMode        bool
	fsSaved       winRect
	fsStyle       uintptr
	fsPlace       windowPlacement
	quitting      bool
	aboutMu       sync.Mutex
	enumCb        uintptr
	msgSeen       atomic.Bool
	font          uintptr
	statusMu      sync.Mutex
	statusMain    string
	statusSub     string
	transpReq     atomic.Bool
	fsReqMu       sync.Mutex
	fsReq         chan bool
	geomSeq       atomic.Int32

	// 迷你小窗（PIP）
	pipOn      atomic.Bool
	pipSaved   winRect
	pipStyle   uintptr
	pipReqMu   sync.Mutex
	pipReq     chan bool
	fitAspect  atomic.Uint64 // math.Float64bits(最近一次待适配的视频宽高比)
	fitLogNano atomic.Int64
}

// monitorWorkArea 返回与窗口距离最近的显示器工作区（物理像素）。
func monitorWorkArea(hwnd uintptr) winRect {
	// 先用窗口所在显示器（多显示器下才不会把窗口搬到主屏）
	if mon, _, _ := pMonitorFromWindow.Call(hwnd, monitorDefaultToNearest); mon != 0 {
		var mi struct {
			cbSize    uint32
			rcMonitor winRect
			rcWork    winRect
			dwFlags   uint32
		}
		mi.cbSize = uint32(unsafe.Sizeof(mi))
		if r, _, _ := pGetMonitorInfoW.Call(mon, uintptr(unsafe.Pointer(&mi))); r != 0 && mi.rcWork.width() > 0 && mi.rcWork.height() > 0 {
			return mi.rcWork
		}
	}
	var wa winRect
	if r, _, _ := pSystemParametersInfoW.Call(spiGetWorkArea, 0, uintptr(unsafe.Pointer(&wa)), 0); r != 0 && wa.width() > 0 && wa.height() > 0 {
		return wa
	}
	return wa
}

// setStatus 更新主窗口背景上绘制的兜底提示文字（WebView2 异常不显示时用户仍能看到提示，而不是纯黑）。
func (w *winUI) setStatus(main, sub string) {
	w.statusMu.Lock()
	w.statusMain, w.statusSub = main, sub
	w.statusMu.Unlock()
	if w.hwnd != 0 {
		pInvalidateRect.Call(w.hwnd, 0, 0)
	}
}

// paintParent 在 WM_PAINT 中绘制背景和兜底提示文字。子窗口（WebView2/mpv）覆盖在它上面。
func (w *winUI) paintParent() {
	var ps paintStruct
	hdc, _, _ := pBeginPaint.Call(w.hwnd, uintptr(unsafe.Pointer(&ps)))
	if hdc == 0 {
		return
	}
	var rc winRect
	pGetClientRect.Call(w.hwnd, uintptr(unsafe.Pointer(&rc)))
	pFillRect.Call(hdc, uintptr(unsafe.Pointer(&rc)), w.brush)
	w.statusMu.Lock()
	mainT, subT := w.statusMain, w.statusSub
	w.statusMu.Unlock()
	if mainT != "" && w.font != 0 {
		old, _, _ := pSelectObject.Call(hdc, w.font)
		pSetBkMode.Call(hdc, bkTransparent)
		pSetTextColor.Call(hdc, 0x00E8E8E8)
		cx := (rc.left + rc.right) / 2
		cy := (rc.top + rc.bottom) / 2
		r1 := winRect{cx - 600, cy - 46, cx + 600, cy - 8}
		pDrawTextW.Call(hdc, uintptr(unsafe.Pointer(u16(mainT))), ^uintptr(0), uintptr(unsafe.Pointer(&r1)), dtCenter|dtVCenter|dtSingleLine|dtNoPrefix)
		if subT != "" {
			pSetTextColor.Call(hdc, 0x00AABBCC)
			r2 := winRect{cx - 600, cy + 2, cx + 600, cy + 44}
			pDrawTextW.Call(hdc, uintptr(unsafe.Pointer(u16(subT))), ^uintptr(0), uintptr(unsafe.Pointer(&r2)), dtCenter|dtVCenter|dtSingleLine|dtNoPrefix)
		}
		if old != 0 {
			pSelectObject.Call(hdc, old)
		}
	}
	pEndPaint.Call(w.hwnd, uintptr(unsafe.Pointer(&ps)))
}

var wui *winUI
var singleInstanceMutex windows.Handle

func u16(s string) *uint16 {
	p, _ := windows.UTF16PtrFromString(s)
	return p
}

func run() {
	runtime.LockOSThread()
	h := newHost()
	globalHost = h
	h.applyConfig(loadConfigRaw())

	w := &winUI{}
	wui = w
	ui = w

	// 单实例：已有实例时把它的窗口带到前台后退出
	if m, err := windows.CreateMutex(nil, false, u16(`Local\MediaPlayerGoShellWindow`)); err == nil {
		singleInstanceMutex = m
	} else if err == windows.ERROR_ALREADY_EXISTS {
		if hw, _, _ := pFindWindowW.Call(uintptr(unsafe.Pointer(u16(className))), 0); hw != 0 {
			pShowWindow.Call(hw, swRestore)
			pSetForegroundWindow.Call(hw)
		}
		return
	}

	// 注意：这里不能调用 SetCurrentProcessExplicitAppUserModelID 设置自定义 AppUserModelID。
	// 自定义 AUMID 与"固定到任务栏"的快捷方式（AUMID 由 exe 路径隐式推导）对不上，Windows 会认为
	// 是两个不同的应用 → 点固定图标运行时任务栏会多出一个新图标，而不是在固定图标上显示运行标记。
	// 保持默认的"按 exe 路径分组"，固定图标与运行实例就能正确合并。任务栏悬停文字由窗口标题保证为 MediaPlayer。

	// 每显示器 DPI 感知（Win10 1703+）
	if r, _, _ := pSetProcessDpiAwarenessContext.Call(^uintptr(3)); r == 0 { // -4 = PER_MONITOR_AWARE_V2
		pSetProcessDPIAware.Call()
	}

	webDir := extractWebAssets()
	if st, err := os.Stat(webDir); err != nil || st.Size() == 0 {
		h.logLine("ERROR", "Shell", "extract web assets failed: "+webDir)
		pMessageBoxW.Call(0, uintptr(unsafe.Pointer(u16("无法写入界面资源文件，程序无法启动。\n目录："+filepath.Dir(webDir)+"\n请检查该目录是否可写，或设置环境变量 MP_CONFIG_DIR 指向可写目录。"))),
			uintptr(unsafe.Pointer(u16(AppName))), 0x10)
		return
	}
	h.logLine("INFO", "Shell", "=== MediaPlayer "+AppVersion+" (Go + WebView2, build r19) starting, configDir="+configDir())
	w.createShellWindow()
	setMainHwndForDialog(w.hwnd)
	h.mpv.setWinHandle(strconv.FormatUint(uint64(w.hwnd), 10))
	w.setStatus("MediaPlayer 正在启动界面…", "")
	// 先显示窗口再创建 WebView2（与 go-webview2 官方示例顺序一致：窗口隐藏时创建的控制器在部分系统上不渲染）
	w.showInitial()
	h.logLine("INFO", "Shell", "window shown hwnd="+strconv.FormatUint(uint64(w.hwnd), 10)+" webDir="+webDir)
	w.startWebView(webDir)
	if w.quitting {
		// Embed 期间用户已点了关闭：nested 消息循环把 WM_QUIT 消费掉了，这里直接收尾退出，避免进程无窗口残留
		if h.mpv != nil {
			h.mpv.Shutdown()
		}
		os.Exit(0)
	}
	go w.keepMpvBelowLoop()

	// 播放器创建子窗口后把它压到 WebView 之下（WebView 需保持在最上层）
	mpvPostEvent = func(kind string) {
		if kind == "start-file" || kind == "playback-restart" || kind == "spawned" {
			w.lowerMpvChild()
		}
	}

	startConfigServer(h)

	var msg winMsg
	for {
		r, _, _ := pGetMessageW.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
		if int32(r) <= 0 {
			break
		}
		pTranslateMessage.Call(uintptr(unsafe.Pointer(&msg)))
		pDispatchMessageW.Call(uintptr(unsafe.Pointer(&msg)))
	}
	if h.mpv != nil {
		h.mpv.Shutdown()
	}
	time.Sleep(150 * time.Millisecond)
	os.Exit(0)
}

// extractWebAssets 把内嵌的 web/ 页面解到配置目录，返回 index.html 的绝对路径。
func extractWebAssets() string {
	dst := filepath.Join(configDir(), "web")
	_ = os.RemoveAll(dst)
	_ = fs.WalkDir(webFS, "web", func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		rel, _ := filepath.Rel("web", p)
		target := filepath.Join(dst, rel)
		if d.IsDir() {
			return os.MkdirAll(target, 0o755)
		}
		b, err := webFS.ReadFile(p)
		if err != nil {
			return nil
		}
		if werr := os.WriteFile(target, b, 0o644); werr != nil {
			log.Printf("[web] write %s: %v", target, werr)
		}
		return nil
	})
	return filepath.Join(dst, "index.html")
}

func (w *winUI) createShellWindow() {
	hm, _, _ := pGetModuleHandleW.Call(0)
	w.hinst = hm
	w.uiTID = windows.GetCurrentThreadId()

	// 图标：rsrc 先生成 manifest（ID 1）再生成图标组（ID 2），逐个尝试后回退系统默认图标
	for _, id := range []uintptr{2, 1, 32512} {
		w.icon, _, _ = pLoadImageW.Call(hm, id, imageIcon, 0, 0, lrDefaultSize|lrShared)
		if w.icon != 0 {
			break
		}
	}
	w.brush, _, _ = pCreateSolidBrush.Call(0x0028120A) // 深蓝黑背景 (BBGGRR)
	cursor, _, _ := pLoadCursorW.Call(0, 32512)
	// 兜底提示文字字体（微软雅黑 UI 22px）
	w.font, _, _ = pCreateFontW.Call(^uintptr(21), 0, 0, 0, 500, 0, 0, 0, 1, 0, 0, 5, 0, uintptr(unsafe.Pointer(u16("Microsoft YaHei UI"))))

	wc := wndClassExW{
		cbSize:        uint32(unsafe.Sizeof(wndClassExW{})),
		lpfnWndProc:   windows.NewCallback(wndProc),
		hInstance:     hm,
		hIcon:         w.icon,
		hIconSm:       w.icon,
		hCursor:       cursor,
		hbrBackground: w.brush,
		lpszClassName: u16(className),
	}
	pRegisterClassExW.Call(uintptr(unsafe.Pointer(&wc)))

	hw, _, _ := pCreateWindowExW.Call(
		0,
		uintptr(unsafe.Pointer(u16(className))),
		uintptr(unsafe.Pointer(u16(AppName))),
		wsOverlappedWindow|wsClipChildren,
		0x80000000, // CW_USEDEFAULT
		0x80000000,
		1280, 720, 0, 0, hm, 0,
	)
	if hw == 0 {
		panic("CreateWindowExW failed")
	}
	w.hwnd = hw
	// 浅色（灰白）标题栏 + 深色标题文字：
	//   DWMWA_USE_IMMERSIVE_DARK_MODE(20) = 0  → Win10 2004+ / Win11 使用浅色标题栏（白/浅灰底 + 深色字）
	//   DWMWA_CAPTION_COLOR(35) = #F2F2F2      → Win11 22H2+ 精确指定灰白底色
	//   DWMWA_TEXT_COLOR(36)    = #1A1A1A      → Win11 22H2+ 指定深色标题文字
	// 旧系统不支持 35/36 时调用会失败，忽略即可（仍为系统浅色标题栏）。
	zero := uint32(0)
	_, _, _ = pDwmSetWindowAttribute.Call(hw, 20, uintptr(unsafe.Pointer(&zero)), 4)
	captionColor := colorref(0xF2, 0xF2, 0xF2) // 灰白 #F2F2F2
	_, _, _ = pDwmSetWindowAttribute.Call(hw, 35, uintptr(unsafe.Pointer(&captionColor)), 4)
	textColor := colorref(0x1A, 0x1A, 0x1A) // 深色 #1A1A1A
	_, _, _ = pDwmSetWindowAttribute.Call(hw, 36, uintptr(unsafe.Pointer(&textColor)), 4)
}

// colorref 生成 Win32 COLORREF（0x00BBGGRR）。
func colorref(r, g, b byte) uint32 {
	return uint32(r) | uint32(g)<<8 | uint32(b)<<16
}

func (w *winUI) showInitial() {
	pShowWindow.Call(w.hwnd, swShow)
	pUpdateWindow.Call(w.hwnd)
	pSetForegroundWindow.Call(w.hwnd)
}

func (w *winUI) startWebView(indexHTML string) {
	globalHost.logLine("INFO", "WebView2", "web assets: "+indexHTML)
	_ = os.Setenv("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", "--autoplay-policy=no-user-gesture-required")
	chrom := edge.NewChromium()
	dataPath := filepath.Join(configDir(), "WebView2")
	_ = os.MkdirAll(dataPath, 0o755)
	chrom.DataPath = dataPath
	chrom.MessageCallback = func(msg string) {
		if w.msgSeen.CompareAndSwap(false, true) {
			globalHost.logLine("INFO", "WebView2", "page message channel ready, windowTitle="+strconv.Quote(windowTitle(w.hwnd)))
			ensureWindowTitle(w.hwnd)
			// 页面脚本已运行。若 WebView2 渲染正常，这行兜底文字会被网页盖住；若用户仍看到它，说明 WebView2 没有画出来。
			w.setStatus("MediaPlayer", "")
		}
		go globalHost.HandleMessage(msg)
	}
	globalHost.logLine("INFO", "WebView2", "embedding...")
	if ok := chrom.Embed(w.hwnd); !ok {
		globalHost.logLine("ERROR", "WebView2", "WebView2 初始化失败（可能未安装 WebView2 Runtime）")
		w.setStatus("无法启动界面组件（Microsoft Edge WebView2 Runtime）", "请安装微软官方 WebView2 Runtime 后重新打开 MediaPlayer")
		pMessageBoxW.Call(w.hwnd, uintptr(unsafe.Pointer(u16("无法启动界面组件（Microsoft Edge WebView2 Runtime）。\n\nWindows 11 与大多数 Windows 10 已自带；若缺失，请安装微软官方 WebView2 Runtime 后重试。"))),
			uintptr(unsafe.Pointer(u16(AppName))), 0x10)
		return
	}
	globalHost.logLine("INFO", "WebView2", "embedded ok")
	ctrl := chrom.GetController()
	if ctrl == nil {
		globalHost.logLine("ERROR", "WebView2", "embedded but controller is nil (window may have been closed during embed)")
		w.setStatus("界面初始化被中断", "请重新打开 MediaPlayer")
		return
	}
	w.chrom = chrom
	w.ctrl = ctrl
	// 启动阶段先用不透明深色背景：保证认证页/等待页在任何系统上都能显示（不依赖透明叠层）。
	// 第一次播放时才切成全透明（见 applyTransparent），让网页层透出下层 mpv 画面。
	if c2 := ctrl.GetICoreWebView2Controller2(); c2 != nil {
		if err := c2.PutDefaultBackgroundColor(edge.COREWEBVIEW2_COLOR{A: 255, R: 10, G: 22, B: 40}); err != nil {
			globalHost.logLine("WARN", "WebView2", "PutDefaultBackgroundColor(opaque): "+err.Error())
		} else {
			globalHost.logLine("INFO", "WebView2", "default background = opaque #0A1628")
		}
	} else {
		globalHost.logLine("WARN", "WebView2", "ICoreWebView2Controller2 不可用（WebView2 Runtime 版本过旧）")
	}
	if err := ctrl.PutIsVisible(true); err != nil {
		globalHost.logLine("WARN", "WebView2", "PutIsVisible(true): "+err.Error())
	}
	if st, err := chrom.GetSettings(); err == nil && st != nil {
		_ = st.PutAreDefaultContextMenusEnabled(false)
		_ = st.PutAreDevToolsEnabled(false)
		_ = st.PutIsZoomControlEnabled(false)
		_ = st.PutIsStatusBarEnabled(false)
	}
	if cw, ch := w.clientSize(); cw > 0 && ch > 0 {
		if err := w.putWebViewBounds(cw, ch, "after embed"); err != nil {
			globalHost.logLine("WARN", "WebView2", "initial bounds: "+err.Error())
		}
	}
	w.logBounds("after embed")
	// file:///C:/Users/.../web/index.html —— 必须带前导斜杠，否则会被解析成 file://C:... 导致空白页
	p := filepath.ToSlash(indexHTML)
	if !strings.HasPrefix(p, "/") {
		p = "/" + p
	}
	fileURL := (&url.URL{Scheme: "file", Path: p}).String()
	globalHost.logLine("INFO", "WebView2", "navigate "+fileURL)
	chrom.Navigate(fileURL)
	_ = ctrl.MoveFocus(0)

	// 启动后前 4 秒每秒重新确认一次可见性与尺寸：部分系统在窗口刚显示时创建的控制器首帧尺寸/可见性不正确。
	go func() {
		for i := 0; i < 8; i++ {
			time.Sleep(500 * time.Millisecond)
			if w.hwnd != 0 && w.ctrl != nil {
				pPostMessageW.Call(w.hwnd, wmAppHealth, 0, 0) // 让 UI 线程做一次 Resize/PutIsVisible
			}
		}
	}()

	// 看门狗：12 秒内页面没有发来任何消息，说明页面没加载或通信中断——写日志并在标题栏提示
	go func() {
		time.Sleep(12 * time.Second)
		if w.msgSeen.Load() {
			return
		}
		globalHost.logLine("ERROR", "WebView2", "page did not respond within 12s; url="+fileURL)
		pSetWindowTextW.Call(w.hwnd, uintptr(unsafe.Pointer(u16(AppName))))
		w.setStatus("MediaPlayer 正在启动界面…", "")
	}()
}

// logBounds 记录 WebView2 控制器当前 bounds、可见性与父窗口客户区大小，便于排查“页面加载了但看不见”。
func (w *winUI) logBounds(when string) {
	if w.ctrl == nil {
		return
	}
	var rc winRect
	pGetClientRect.Call(w.hwnd, uintptr(unsafe.Pointer(&rc)))
	b := "?"
	if bb, err := w.ctrl.GetBounds(); err == nil && bb != nil {
		b = strconv.Itoa(int(bb.Left)) + "," + strconv.Itoa(int(bb.Top)) + "," + strconv.Itoa(int(bb.Right-bb.Left)) + "x" + strconv.Itoa(int(bb.Bottom-bb.Top))
	}
	vis := "?"
	if r, _, _ := pIsWindowVisible.Call(w.hwnd); r != 0 {
		vis = "visible"
	} else {
		vis = "hidden"
	}
	globalHost.logLine("INFO", "WebView2", "bounds("+when+") webview="+b+" client="+strconv.Itoa(int(rc.width()))+"x"+strconv.Itoa(int(rc.height()))+" hwnd="+vis)
}

// applyTransparent 在 UI 线程把 WebView2 背景切成全透明（第一次播放前调用），让网页层透出下层 mpv 视频。
func (w *winUI) applyTransparent() {
	if w.ctrl == nil {
		return
	}
	c2 := w.ctrl.GetICoreWebView2Controller2()
	if c2 == nil {
		globalHost.logLine("WARN", "WebView2", "透明背景不可用：ICoreWebView2Controller2 为 nil")
		return
	}
	if err := c2.PutDefaultBackgroundColor(edge.COREWEBVIEW2_COLOR{A: 0, R: 0, G: 0, B: 0}); err != nil {
		globalHost.logLine("WARN", "WebView2", "PutDefaultBackgroundColor(transparent): "+err.Error())
		return
	}
	globalHost.logLine("INFO", "WebView2", "default background = transparent")
	_ = w.ctrl.PutIsVisible(true)
	if cw, ch := w.clientSize(); cw > 0 && ch > 0 {
		_ = w.putWebViewBounds(cw, ch, "transparent")
	}
	// 进入播放界面后清掉兜底文字，避免透明网页层下方的提示文字透出来
	w.setStatus("", "")
}

// SetTransparent 由任意 goroutine 调用，请求把 WebView2 背景切成透明。
func (w *winUI) SetTransparent(on bool) {
	if !on {
		return
	}
	if w.transpReq.CompareAndSwap(false, true) && w.hwnd != 0 {
		pPostMessageW.Call(w.hwnd, wmAppTransp, 0, 0)
	}
}

// keepMpvBelowLoop 每 250ms 通知 UI 线程做一次几何校验（ensureGeometry）：
// 把 mpv 子窗口压到 Z 序底部并校正到主窗口客户区大小，同时核对/修正 WebView2 控制器 bounds。
// 这样即使某次 WM_SIZE 没处理到、或全屏/还原/DPI 切换后尺寸没跟上，也会在 250ms 内自动纠正。
func (w *winUI) keepMpvBelowLoop() {
	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	for range ticker.C {
		if w.hwnd == 0 {
			continue
		}
		pPostMessageW.Call(w.hwnd, wmAppGeomCheck, 0, 0)
	}
}

// clientSize 返回主窗口客户区当前宽高（物理像素）。
func (w *winUI) clientSize() (int32, int32) {
	var rc winRect
	if r, _, _ := pGetClientRect.Call(w.hwnd, uintptr(unsafe.Pointer(&rc))); r == 0 {
		return 0, 0
	}
	return rc.right - rc.left, rc.bottom - rc.top
}

// wvCtrlVtbl 只列出 ICoreWebView2Controller 中我们要直接调用的前几个虚函数（顺序必须与 WebView2 SDK 一致）：
// IUnknown(3) → get_IsVisible / put_IsVisible / get_Bounds / put_Bounds。
type wvCtrlVtbl struct {
	QueryInterface edge.ComProc
	AddRef         edge.ComProc
	Release        edge.ComProc
	GetIsVisible   edge.ComProc
	PutIsVisible   edge.ComProc
	GetBounds      edge.ComProc
	PutBounds      edge.ComProc
}
type wvCtrl struct{ vtbl *wvCtrlVtbl }

// putWebViewBounds 直接调用 ICoreWebView2Controller::put_Bounds。
// 注意：WebView2 只要被显式设置过一次 bounds，就不会再自动跟随父窗口尺寸，
// 所以每次窗口尺寸/全屏变化后都必须重新设置，否则网页可视区域会停留在旧尺寸
// （表现为全屏后设置菜单/节目单/信息栏仍按旧窗口大小排版，出现在屏幕中间）。
func (w *winUI) putWebViewBounds(cw, ch int32, tag string) error {
	if w.ctrl == nil || cw <= 0 || ch <= 0 {
		return nil
	}
	rc := winRect{left: 0, top: 0, right: cw, bottom: ch}
	c := (*wvCtrl)(unsafe.Pointer(w.ctrl))
	hr, _, _ := c.vtbl.PutBounds.Call(uintptr(unsafe.Pointer(w.ctrl)), uintptr(unsafe.Pointer(&rc)))
	if int64(hr) < 0 {
		return fmt.Errorf("put_Bounds(%s) %dx%d hr=0x%08x", tag, cw, ch, uint32(hr))
	}
	return nil
}

// ensureGeometry 必须在 UI 线程调用：核对 WebView2 控制器 bounds 是否等于当前客户区，不等则立刻重设并记日志；
// 同时刷新 mpv 子窗口的目标尺寸并把它铺满客户区。
func (w *winUI) ensureGeometry(tag string) {
	if w.hwnd == 0 || w.quitting {
		return
	}
	cw, ch := w.clientSize()
	if cw <= 0 || ch <= 0 {
		return
	}
	w.mpvW.Store(cw)
	w.mpvH.Store(ch)
	if w.ctrl != nil {
		b, err := w.ctrl.GetBounds()
		match := false
		old := "?"
		if err == nil && b != nil {
			old = fmt.Sprintf("%d,%d,%dx%d", int32(b.Left), int32(b.Top), int32(b.Right-b.Left), int32(b.Bottom-b.Top))
			match = int32(b.Left) == 0 && int32(b.Top) == 0 && int32(b.Right-b.Left) == cw && int32(b.Bottom-b.Top) == ch
		}
		if !match {
			perr := w.putWebViewBounds(cw, ch, tag)
			now := time.Now().UnixNano()
			last := w.boundsLogNano.Load()
			if now-last > int64(2*time.Second) && w.boundsLogNano.CompareAndSwap(last, now) {
				if perr != nil {
					globalHost.logLine("ERROR", "WebView2", fmt.Sprintf("bounds fix(%s) failed: old=%s client=%dx%d err=%v", tag, old, cw, ch, perr))
				} else {
					globalHost.logLine("INFO", "WebView2", fmt.Sprintf("bounds fix(%s): old=%s -> 0,0,%dx%d", tag, old, cw, ch))
				}
			}
		}
	}
	w.lowerMpvChild()
}

// lowerMpvChild 让 mpv 创建的子窗口铺满主窗口客户区（0,0 起，宽高=客户区宽高）并压到子窗口 Z 序底部。
// 目标尺寸存放在 winUI 的 atomic 字段里，由回调每次实时读取（r6 的闭包把首次尺寸 cw/ch 捕获死了，
// 之后窗口放大/全屏/小窗都不会更新，导致画面周围出现黑边、全屏时视频只占左上角一块）。
func (w *winUI) lowerMpvChild() {
	if w.hwnd == 0 {
		return
	}
	cw, ch := w.clientSize()
	if cw <= 0 || ch <= 0 {
		return
	}
	w.mpvW.Store(cw)
	w.mpvH.Store(ch)
	if w.enumCb == 0 {
		w.enumCb = windows.NewCallback(func(child uintptr, _ uintptr) uintptr {
			if globalHost == nil || globalHost.mpv == nil {
				return 1
			}
			pid := globalHost.mpv.CurrentPID()
			if pid == 0 {
				return 1
			}
			var cpid uint32
			_, _, _ = pGetWindowThreadPID.Call(child, uintptr(unsafe.Pointer(&cpid)))
			if int(cpid) == pid {
				tw, th := w.mpvW.Load(), w.mpvH.Load()
				if tw <= 0 || th <= 0 {
					return 1
				}
				// 跨进程子窗口：用异步位置的 SetWindowPos 既改 Z 序又铺满客户区，不阻塞 UI 线程
				pSetWindowPos.Call(child, hwndBottom, 0, 0, uintptr(tw), uintptr(th), swpNoActivate|swpAsyncWindowPos)
			}
			return 1
		})
	}
	_, _, _ = pEnumChildWindows.Call(w.hwnd, w.enumCb, 0)
}

func (w *winUI) wmSize() {
	w.geomSeq.Add(1)
	w.ensureGeometry("wm_size")
}

// afterGeometryChange 在窗口尺寸/全屏状态变化后，强制刷新 WebView2 bounds、通知父窗口位置变化并让 mpv 子窗口跟随。
func (w *winUI) afterGeometryChange(tag string) {
	if w.ctrl != nil {
		_ = w.ctrl.NotifyParentWindowPositionChanged()
	}
	w.ensureGeometry(tag)
	w.logBounds(tag)
	// 窗口刚刚 SetWindowPos 后系统还会补发 WM_SIZE / WebView2 内部布局也是异步的：
	// 在随后几个时间点再做几次健康检查（切到 UI 线程执行），确保全屏/还原后页面和 mpv 画面尺寸都跟上。
	seq := w.geomSeq.Add(1)
	for _, d := range []time.Duration{60 * time.Millisecond, 220 * time.Millisecond, 600 * time.Millisecond, 1200 * time.Millisecond} {
		delay := d
		go func() {
			time.Sleep(delay)
			if w.hwnd != 0 && w.geomSeq.Load() == seq {
				pPostMessageW.Call(w.hwnd, wmAppHealth, 0, 0)
			}
		}()
	}
}

// ───────────────────────────── UI 接口实现 ─────────────────────────────

// Eval 线程安全地把一段 JS 排到 UI 线程执行。
func (w *winUI) Eval(js string) {
	if w.hwnd == 0 {
		return
	}
	w.evalMu.Lock()
	w.evalQueue = append(w.evalQueue, js)
	w.evalMu.Unlock()
	pPostMessageW.Call(w.hwnd, wmAppEval, 0, 0)
}

func (w *winUI) drainEval() {
	w.evalMu.Lock()
	q := w.evalQueue
	w.evalQueue = nil
	w.evalMu.Unlock()
	for _, js := range q {
		if w.chrom != nil {
			w.chrom.Eval(js)
		}
	}
}

// ToggleFullscreen 可在任意 goroutine 调用：窗口样式/位置、WebView2 bounds、mpv 子窗口的修改
// 全部排到 UI 线程执行（UI 线程上直接执行；其他线程通过 PostMessage(wmAppFsToggle) + channel 等结果）。
func (w *winUI) ToggleFullscreen() bool {
	if w.uiTID == 0 || windows.GetCurrentThreadId() == w.uiTID {
		return w.doToggleFullscreen()
	}
	ch := make(chan bool, 1)
	w.fsReqMu.Lock()
	w.fsReq = ch
	w.fsReqMu.Unlock()
	posted, _, _ := pPostMessageW.Call(w.hwnd, wmAppFsToggle, 0, 0)
	if w.hwnd == 0 || posted == 0 {
		w.fsReqMu.Lock()
		w.fsReq = nil
		w.fsReqMu.Unlock()
		return w.IsFullscreen()
	}
	select {
	case r := <-ch:
		return r
	case <-time.After(2 * time.Second):
		globalHost.logLine("WARN", "Window", "toggle-fullscreen: UI thread did not answer in 2s")
		return w.IsFullscreen()
	}
}

// doToggleFullscreen 必须在 UI 线程执行。
func (w *winUI) doToggleFullscreen() bool {
	globalHost.logLine("INFO", "Window", fmt.Sprintf("toggle-fullscreen from=%v client-before=%dx%d", w.fsMode, w.clientW(), w.clientH()))
	if w.pipOn.Load() {
		// 小窗状态下切全屏：先恢复普通窗口（不广播），再从普通窗口进入全屏
		w.doExitPip(false)
		w.afterGeometryChange("exit-pip-for-fs")
		emit("pip:state", false)
	}
	if !w.fsMode {
		w.fsMode = true
		style, _, _ := pGetWindowLongPtrW.Call(w.hwnd, gwlpStyle)
		w.fsStyle = style
		pGetWindowRect.Call(w.hwnd, uintptr(unsafe.Pointer(&w.fsSaved)))
		mon, _, _ := pMonitorFromWindow.Call(w.hwnd, monitorDefaultToNearest)
		var mi struct {
			cbSize    uint32
			rcMonitor winRect
			rcWork    winRect
			dwFlags   uint32
		}
		mi.cbSize = uint32(unsafe.Sizeof(mi))
		pGetMonitorInfoW.Call(mon, uintptr(unsafe.Pointer(&mi)))
		newStyle := (style &^ wsOverlappedWindow) | wsPopup | wsVisible | wsClipChildren
		pSetWindowLongPtrW.Call(w.hwnd, gwlpStyle, newStyle)
		pSetWindowPos.Call(w.hwnd, hwndTop, uintptr(mi.rcMonitor.left), uintptr(mi.rcMonitor.top),
			uintptr(mi.rcMonitor.width()), uintptr(mi.rcMonitor.height()), swpFrameChanged|swpShowWindow)
	} else {
		w.fsMode = false
		pSetWindowLongPtrW.Call(w.hwnd, gwlpStyle, w.fsStyle)
		pSetWindowPos.Call(w.hwnd, hwndTop, uintptr(w.fsSaved.left), uintptr(w.fsSaved.top),
			uintptr(w.fsSaved.width()), uintptr(w.fsSaved.height()), swpFrameChanged|swpShowWindow)
	}
	w.afterGeometryChange("toggle-fs")
	// 退出全屏后按当前比例模式重新贴合窗口（全屏期间切过频道/改过比例时，还原的窗口尺寸可能是旧比例的）
	if !w.fsMode && globalHost != nil && globalHost.mpv != nil {
		a := 0.0
		switch globalHost.cfgSnapshot().Prefs.ScaleMode {
		case 0:
			a = globalHost.mpv.LastAspect()
		case 1:
			a = 16.0 / 9.0
		case 4:
			a = 16.0 / 10.0
		case 3:
			a = 4.0 / 3.0
		}
		if a > 0.2 && a < 6 {
			w.FitVideoAspect(a)
		}
	}
	globalHost.logLine("INFO", "Window", fmt.Sprintf("toggle-fullscreen to=%v client-after=%dx%d", w.fsMode, w.clientW(), w.clientH()))
	emit("window:fullscreen", w.fsMode)
	return w.fsMode
}

func (w *winUI) clientW() int32 {
	var rc winRect
	pGetClientRect.Call(w.hwnd, uintptr(unsafe.Pointer(&rc)))
	return rc.width()
}

func (w *winUI) clientH() int32 {
	var rc winRect
	pGetClientRect.Call(w.hwnd, uintptr(unsafe.Pointer(&rc)))
	return rc.height()
}

func (w *winUI) IsFullscreen() bool { return w.fsMode }

func (w *winUI) Minimize() {
	pShowWindow.Call(w.hwnd, 6) // SW_MINIMIZE
}

func (w *winUI) Close() {
	pPostMessageW.Call(w.hwnd, wmAppClose, 0, 0)
}

func (w *winUI) shutdownApp() {
	if w.quitting {
		return
	}
	w.quitting = true
	// 立刻隐藏并销毁窗口、结束消息循环；mpv 的收尾（最多 1.5 秒）放到消息循环之后做，
	// 这样点关闭按钮时窗口立即消失，不会出现“点了没反应/卡住”的假死感。
	pShowWindow.Call(w.hwnd, swHide)
	pDestroyWindow.Call(w.hwnd)
	pPostQuitMessage.Call(0)
}

// ───────────────────────────── 迷你小窗（PIP） ─────────────────────────────

// IsPip 返回当前是否处于迷你小窗模式。
func (w *winUI) IsPip() bool { return w.pipOn.Load() }

// EnterPip 进入迷你小窗（右下角置顶小窗），可在任意 goroutine 调用。
func (w *winUI) EnterPip() bool {
	if w.uiTID == 0 || windows.GetCurrentThreadId() == w.uiTID {
		return w.doEnterPip()
	}
	ch := make(chan bool, 1)
	w.pipReqMu.Lock()
	w.pipReq = ch
	w.pipReqMu.Unlock()
	posted, _, _ := pPostMessageW.Call(w.hwnd, wmAppPipEnter, 0, 0)
	if w.hwnd == 0 || posted == 0 {
		w.pipReqMu.Lock()
		w.pipReq = nil
		w.pipReqMu.Unlock()
		return w.IsPip()
	}
	select {
	case r := <-ch:
		return r
	case <-time.After(2 * time.Second):
		globalHost.logLine("WARN", "Window", "enter-pip: UI thread did not answer in 2s")
		return w.IsPip()
	}
}

// ExitPip 退出迷你小窗，恢复正常窗口大小与位置。可在任意 goroutine 调用。
func (w *winUI) ExitPip() bool {
	if w.uiTID == 0 || windows.GetCurrentThreadId() == w.uiTID {
		return w.doExitPip(true)
	}
	ch := make(chan bool, 1)
	w.pipReqMu.Lock()
	w.pipReq = ch
	w.pipReqMu.Unlock()
	posted, _, _ := pPostMessageW.Call(w.hwnd, wmAppPipExit, 0, 0)
	if w.hwnd == 0 || posted == 0 {
		w.pipReqMu.Lock()
		w.pipReq = nil
		w.pipReqMu.Unlock()
		return w.IsPip()
	}
	select {
	case r := <-ch:
		return r
	case <-time.After(2 * time.Second):
		globalHost.logLine("WARN", "Window", "exit-pip: UI thread did not answer in 2s")
		return w.IsPip()
	}
}

// replyPip 把 doEnterPip/doExitPip 的结果回给等待中的 EnterPip/ExitPip 调用方。
func (w *winUI) replyPip(res bool) {
	w.pipReqMu.Lock()
	ch := w.pipReq
	w.pipReq = nil
	w.pipReqMu.Unlock()
	if ch != nil {
		select {
		case ch <- res:
		default:
		}
	}
}

// doEnterPip 必须在 UI 线程执行：把窗口缩成右下角 480x270 的置顶无边框小窗（保留标题栏便于拖动/关闭）。
func (w *winUI) doEnterPip() bool {
	if w.pipOn.Load() {
		return true
	}
	if w.hwnd == 0 || w.quitting {
		return false
	}
	if w.fsMode {
		// 先退出全屏，这样下面保存的 pipSaved 才是“普通窗口”的位置和大小
		w.doToggleFullscreen()
	}
	pGetWindowRect.Call(w.hwnd, uintptr(unsafe.Pointer(&w.pipSaved)))
	style, _, _ := pGetWindowLongPtrW.Call(w.hwnd, gwlpStyle)
	w.pipStyle = style
	wa := monitorWorkArea(w.hwnd)
	const pw, ph = 480, 270
	x := wa.right - pw - 14
	y := wa.bottom - ph - 14
	if x < wa.left {
		x = wa.left
	}
	if y < wa.top {
		y = wa.top
	}
	// 保留 WS_THICKFRAME（可拖动边框手动调整小窗大小），只去掉最大化/最小化按钮
	newStyle := style &^ (wsMaximizeBox | wsMinimizeBox)
	pSetWindowLongPtrW.Call(w.hwnd, gwlpStyle, newStyle)
	pSetWindowPos.Call(w.hwnd, hwndTopmost, uintptr(x), uintptr(y), pw, ph, swpFrameChanged|swpShowWindow)
	w.pipOn.Store(true)
	w.afterGeometryChange("enter-pip")
	globalHost.logLine("INFO", "Window", fmt.Sprintf("enter-pip rect=%d,%d %dx%d saved=%dx%d", x, y, pw, ph, w.pipSaved.width(), w.pipSaved.height()))
	emit("pip:state", true)
	return true
}

// doExitPip 必须在 UI 线程执行：恢复进入小窗前的窗口样式与位置；notify=false 时只恢复不广播（用于进入全屏前）。
func (w *winUI) doExitPip(notify bool) bool {
	if !w.pipOn.Load() {
		return false
	}
	w.pipOn.Store(false)
	saved := w.pipSaved
	if saved.width() < 320 || saved.height() < 180 {
		saved = winRect{left: 120, top: 80, right: 120 + 1280, bottom: 80 + 720}
	}
	pSetWindowLongPtrW.Call(w.hwnd, gwlpStyle, w.pipStyle)
	pSetWindowPos.Call(w.hwnd, hwndNotTopmost, uintptr(saved.left), uintptr(saved.top),
		uintptr(saved.width()), uintptr(saved.height()), swpFrameChanged|swpShowWindow)
	w.afterGeometryChange("exit-pip")
	globalHost.logLine("INFO", "Window", fmt.Sprintf("exit-pip rect=%d,%d %dx%d", saved.left, saved.top, saved.width(), saved.height()))
	if notify {
		emit("pip:state", false)
	}
	return true
}

// SetPipEnabled 仅为兼容旧接口保留：迷你小窗改为由界面上的“迷你小窗播放”入口/事件显式触发。
func (w *winUI) SetPipEnabled(on bool) {}

// ───────────────────────────── 画面比例自适应（去黑边） ─────────────────────────────

// FitVideoAspect 由 mpv 属性回调（任意 goroutine）调用：在原始比例/强制比例模式下，
// 按视频画面实际宽高比调整窗口宽度（必要时调整高度），让画面正好铺满窗口，左右/上下不再留黑边。
func (w *winUI) FitVideoAspect(aspect float64) {
	if w.hwnd == 0 || w.quitting || aspect <= 0.2 || aspect >= 6 {
		return
	}
	w.fitAspect.Store(math.Float64bits(aspect))
	pPostMessageW.Call(w.hwnd, wmAppAspectFit, 0, 0)
}

// doFitAspect 必须在 UI 线程执行。
func (w *winUI) doFitAspect() {
	bits := w.fitAspect.Swap(0)
	if bits == 0 || w.hwnd == 0 || w.quitting || w.fsMode || w.pipOn.Load() {
		return
	}
	aspect := math.Float64frombits(bits)
	mode := 0
	if globalHost != nil {
		mode = globalHost.cfgSnapshot().Prefs.ScaleMode
	}
	// 铺满全屏(5)/放大裁剪(2) 由 mpv 处理黑边，不需要改窗口；其余比例模式都按目标比例贴合窗口
	if mode == 5 || mode == 2 {
		return
	}
	if r, _, _ := pIsZoomed.Call(w.hwnd); r != 0 {
		return // 最大化时不动窗口
	}
	if r, _, _ := pIsIconic.Call(w.hwnd); r != 0 {
		return
	}
	cw, ch := w.clientSize()
	if cw < 100 || ch < 100 {
		return
	}
	cur := float64(cw) / float64(ch)
	if math.Abs(cur-aspect) <= aspect*0.012 {
		return // 已经贴合（1.2% 以内）
	}
	var wr winRect
	if r, _, _ := pGetWindowRect.Call(w.hwnd, uintptr(unsafe.Pointer(&wr))); r == 0 || wr.width() <= 0 || wr.height() <= 0 {
		return
	}
	extraW := wr.width() - cw
	extraH := wr.height() - ch
	if extraW < 0 {
		extraW = 0
	}
	if extraH < 0 {
		extraH = 0
	}
	wa := monitorWorkArea(w.hwnd)
	maxW, maxH := wa.width(), wa.height()
	if maxW < 320 {
		maxW = 1920
	}
	if maxH < 240 {
		maxH = 1080
	}
	const minW, minH = 640, 360

	newWinW := int32(math.Round(float64(ch)*aspect)) + extraW
	newWinH := wr.height()
	if newWinW > maxW {
		// 宽度超出工作区：保持最大宽度，改为收紧高度
		newWinW = maxW
		newCH := int32(math.Round(float64(maxW-extraW) / aspect))
		newWinH = newCH + extraH
	}
	if newWinH > maxH {
		newWinH = maxH
		newCH := maxH - extraH
		newWinW = int32(math.Round(float64(newCH)*aspect)) + extraW
		if newWinW > maxW {
			newWinW = maxW
		}
	}
	if newWinW < minW {
		newWinW = minW
	}
	if newWinH < minH {
		newWinH = minH
	}
	if newWinW == wr.width() && newWinH == wr.height() {
		return
	}
	// 以原窗口中心为锚点缩放
	left := wr.left - (newWinW-wr.width())/2
	top := wr.top - (newWinH-wr.height())/2
	if left < wa.left {
		left = wa.left
	}
	if left+newWinW > wa.right {
		left = wa.right - newWinW
	}
	if top < wa.top {
		top = wa.top
	}
	if top+newWinH > wa.bottom {
		top = wa.bottom - newWinH
	}
	if left < wa.left {
		left = wa.left
	}
	if top < wa.top {
		top = wa.top
	}
	pSetWindowPos.Call(w.hwnd, 0, uintptr(left), uintptr(top), uintptr(newWinW), uintptr(newWinH), swpNoZOrder|swpNoActivate)
	w.afterGeometryChange("aspect-fit")
	now := time.Now().UnixNano()
	last := w.fitLogNano.Swap(now)
	if now-last > int64(time.Second) {
		globalHost.logLine("INFO", "Window", fmt.Sprintf("aspect-fit: video=%.4f client %dx%d (%.3f) -> window %dx%d at %d,%d (mode=%d)", aspect, cw, ch, cur, newWinW, newWinH, left, top, mode))
	}
}

func (w *winUI) Quit() {
	pPostMessageW.Call(w.hwnd, wmAppClose, 0, 0)
}

func (w *winUI) SetAutoStart(enabled bool) error {
	k, _, err := registry.CreateKey(registry.CURRENT_USER, `Software\Microsoft\Windows\CurrentVersion\Run`, registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer k.Close()
	const valName = "MediaPlayerWindows"
	if !enabled {
		if err := k.DeleteValue(valName); err != nil && err != registry.ErrNotExist {
			return err
		}
		return nil
	}
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	return k.SetStringValue(valName, `"`+exe+`"`)
}

func (w *winUI) OpenExternal(u string) {
	pShellExecuteW.Call(0, uintptr(unsafe.Pointer(u16("open"))), uintptr(unsafe.Pointer(u16(u))), 0, 0, swShowNormal)
}

func (w *winUI) SysInfo() map[string]any {
	hn, _ := os.Hostname()
	osName, osRel := windowsVersion()
	return map[string]any{
		"hostname":    hn,
		"osName":      osName,
		"osRelease":   osRel,
		"platform":    "win32",
		"arch":        runtime.GOARCH,
		"version":     AppVersion,
		"deviceModel": deviceModelName(hn),
	}
}

func deviceModelName(hn string) string {
	if strings.Contains(strings.ToLower(hn), "windows") {
		return hn
	}
	return "Windows PC (" + hn + ")"
}

func (w *winUI) About(deviceID string) map[string]any {
	hn, _ := os.Hostname()
	osName, osRel := windowsVersion()
	cpu := "未知"
	if k, err := registry.OpenKey(registry.LOCAL_MACHINE, `HARDWARE\DESCRIPTION\System\CentralProcessor\0`, registry.QUERY_VALUE); err == nil {
		if s, _, err := k.GetStringValue("ProcessorNameString"); err == nil {
			cpu = s
		}
		k.Close()
	}
	cpu = trimSpaces(cpu) + " (" + strconv.Itoa(runtime.NumCPU()) + " 核)"
	var ms struct {
		length               uint32
		memoryLoad           uint32
		totalPhys, availPhys uint64
		totalPageFile        uint64
		availPageFile        uint64
		totalVirtual         uint64
		availVirtual         uint64
		availExtendedVirtual uint64
	}
	ms.length = uint32(unsafe.Sizeof(ms))
	procGlobalMemoryStatusEx.Call(uintptr(unsafe.Pointer(&ms)))
	ram := fmt.Sprintf("%.1f GB", float64(ms.totalPhys)/1024/1024/1024)
	ip := getLanIP()
	if ip == "" {
		ip = "未知"
	}
	return map[string]any{
		"os":       fmt.Sprintf("%s (%s)", osName, osRel),
		"hardware": fmt.Sprintf("%s · x64", hn),
		"cpu":      cpu,
		"ram":      ram,
		"ip":       ip,
		"deviceId": deviceID,
		"version":  AppVersion,
		"player":   "mpv (libmpv)",
		"electron": "—",
		"shell":    "Go + WebView2",
	}
}

var procGlobalMemoryStatusEx = kernel32.NewProc("GlobalMemoryStatusEx")

func trimSpaces(s string) string {
	for len(s) > 0 && (s[0] == ' ' || s[0] == '\t') {
		s = s[1:]
	}
	for len(s) > 0 && (s[len(s)-1] == ' ' || s[len(s)-1] == '\t') {
		s = s[:len(s)-1]
	}
	return s
}

func windowsVersion() (string, string) {
	var vi struct {
		dwOSVersionInfoSize uint32
		dwMajorVersion      uint32
		dwMinorVersion      uint32
		dwBuildNumber       uint32
		dwPlatformId        uint32
		szCSDVersion        [128]uint16
	}
	vi.dwOSVersionInfoSize = uint32(unsafe.Sizeof(vi))
	_, _, _ = pRtlGetVersion.Call(uintptr(unsafe.Pointer(&vi)))
	name := "Windows 10"
	if vi.dwBuildNumber >= 22000 {
		name = "Windows 11"
	}
	return name, fmt.Sprintf("%d.%d.%d", vi.dwMajorVersion, vi.dwMinorVersion, vi.dwBuildNumber)
}

// ───────────────────────────── 窗口过程 ─────────────────────────────

func loword(v uintptr) uint32 { return uint32(v & 0xFFFF) }

// windowTitle 读取窗口当前标题。
func windowTitle(hwnd uintptr) string {
	n, _, _ := pGetWindowTextLengthW.Call(hwnd)
	if n == 0 || n > 2048 {
		return ""
	}
	buf := make([]uint16, n+2)
	k, _, _ := pGetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	if k == 0 {
		return ""
	}
	return windows.UTF16ToString(buf[:k])
}

// ensureWindowTitle 把窗口标题强制为 "MediaPlayer"。
// 某些情况下（WebView2/页面/系统组件回写标题）任务栏悬停提示会变成小写 "mediaplayer" 或页面标题，这里纠正回来。
func ensureWindowTitle(hwnd uintptr) {
	if hwnd == 0 {
		return
	}
	cur := strings.TrimSpace(windowTitle(hwnd))
	if cur == AppName {
		return
	}
	// 空标题，或被改写成大小写不同的 mediaplayer / 其他非预期标题 → 统一改回 AppName；
	// 但保留启动兜底提示（含 "界面未加载"）这类我们自己设置的诊断标题。
	if cur != "" && strings.Contains(cur, "界面未加载") {
		return
	}
	pSetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(u16(AppName))))
	if globalHost != nil {
		globalHost.logLine("INFO", "Shell", "window title fixed: "+strconv.Quote(cur)+" -> "+AppName)
	}
}

func wndProc(hwnd uintptr, msg uint32, wParam, lParam uintptr) uintptr {
	w := wui
	if msg == wmSetText && lParam != 0 {
		// 任何把标题设置成 "mediaplayer"（大小写不敏感）的请求，一律换成规范写法 "MediaPlayer"
		in := windows.UTF16PtrToString((*uint16)(unsafe.Pointer(lParam)))
		if strings.EqualFold(strings.TrimSpace(in), AppName) && in != AppName {
			lParam = uintptr(unsafe.Pointer(u16(AppName)))
		}
	}
	switch msg {
	case wmSize:
		if w != nil {
			w.wmSize()
		}
		return 0
	case wmMove, wmWindowPosChanged:
		if w != nil && w.ctrl != nil {
			_ = w.ctrl.NotifyParentWindowPositionChanged()
		}
		return 0
	case wmDisplayChange, wmDPIChanged:
		if w != nil && !w.quitting {
			w.afterGeometryChange("display/dpi change")
		}
		return 0
	case wmGetMinMaxInfo:
		if w != nil && !w.fsMode {
			mmi := (*minMaxInfo)(unsafe.Pointer(lParam))
			if w.pipOn.Load() {
				mmi.ptMinTrack = point{320, 180} // 迷你小窗：允许拖得更小
			} else {
				mmi.ptMinTrack = point{640, 360}
			}
		}
		return 0
	case wmNCLButtonDblClk:
		// 迷你小窗：双击标题栏不最大化/不改变窗口尺寸（小窗大小由用户拖边框决定）
		if w != nil && w.pipOn.Load() {
			return 0
		}
	case wmSetFocus, wmActivate:
		if w != nil && w.ctrl != nil {
			_ = w.ctrl.MoveFocus(0)
		}
		return 0
	case wmPaint:
		if w != nil {
			w.paintParent()
		}
		return 0
	case wmEraseBkgnd:
		return 1
	case wmAppEval:
		if w != nil && !w.quitting {
			w.drainEval()
		}
		return 0
	case wmAppTransp:
		if w != nil && !w.quitting {
			w.applyTransparent()
		}
		return 0
	case wmAppFsToggle:
		if w != nil && !w.quitting {
			res := w.doToggleFullscreen()
			w.fsReqMu.Lock()
			ch := w.fsReq
			w.fsReq = nil
			w.fsReqMu.Unlock()
			if ch != nil {
				select {
				case ch <- res:
				default:
				}
			}
		}
		return 0
	case wmAppGeomCheck:
		if w != nil && !w.quitting {
			w.ensureGeometry("watchdog")
		}
		return 0
	case wmAppPipEnter:
		if w != nil && !w.quitting {
			w.replyPip(w.doEnterPip())
		}
		return 0
	case wmAppPipExit:
		if w != nil && !w.quitting {
			w.replyPip(w.doExitPip(true))
		}
		return 0
	case wmAppAspectFit:
		if w != nil && !w.quitting {
			w.doFitAspect()
		}
		return 0
	case wmAppHealth:
		if w != nil && !w.quitting && w.ctrl != nil {
			ensureWindowTitle(w.hwnd)
			_ = w.ctrl.PutIsVisible(true)
			w.ensureGeometry("healthcheck")
			w.logBounds("healthcheck")
		}
		return 0
	case wmAppClose:
		if w != nil {
			w.shutdownApp()
		}
		return 0
	case wmClose:
		if w != nil && !w.quitting {
			w.shutdownApp()
		}
		return 0
	case wmDestroy:
		pPostQuitMessage.Call(0)
		return 0
	}
	r, _, _ := pDefWindowProcW.Call(hwnd, uintptr(msg), wParam, lParam)
	return r
}

func processAlive(pid int) bool {
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return false
	}
	defer windows.CloseHandle(h)
	var code uint32
	if err := windows.GetExitCodeProcess(h, &code); err != nil {
		return false
	}
	return code == 259 // STILL_ACTIVE
}

func killProcess(pid int) error {
	p, err := os.FindProcess(pid)
	if err != nil {
		return err
	}
	return p.Kill()
}

// prepareCmd Windows 下隐藏 mpv.exe 的控制台窗口（GUI 子系统进程启动控制台程序时默认会弹黑框）。
func prepareCmd(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
}
