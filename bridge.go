package main

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

// UI 是平台相关能力（窗口 / 托盘 / 系统信息），Windows 与无界面测试构建分别实现。
type UI interface {
	Eval(js string)         // 在 WebView2 页面线程安全地执行一段 JS
	ToggleFullscreen() bool // 返回切换后的全屏状态
	IsFullscreen() bool
	Minimize()
	Close()
	EnterPip() bool // 进入迷你小窗，返回是否处于小窗
	ExitPip() bool  // 退出迷你小窗，返回是否仍在小窗
	SetPipEnabled(bool)
	FitVideoAspect(aspect float64) // 按视频宽高比调整窗口，让画面铺满窗口无黑边
	SetTransparent(bool)           // 需要显示悬浮界面时把 WebView2 背景切为透明（透出下层 mpv 画面）
	Quit()
	SetAutoStart(bool) error
	OpenExternal(url string)
	About(deviceID string) map[string]any
	SysInfo() map[string]any
}

var ui UI

// Host 持有宿主状态与全部 bridge 处理器。
type Host struct {
	mu      sync.Mutex
	raw     []byte
	cfg     Config
	mpv     *MpvHost
	callSeq int
	calls   map[int]chan callResult
	logMu   sync.Mutex
	logDay  string
	logFile *os.File
	invMu   sync.Mutex
	invCnt  map[string]int
}

type callResult struct {
	OK     bool            `json:"ok"`
	Result json.RawMessage `json:"result"`
	Error  string          `json:"error"`
}

func newHost() *Host {
	h := &Host{calls: map[int]chan callResult{}}
	h.mpv = newMpvHost(h)
	return h
}

func (h *Host) applyConfig(raw []byte) {
	var c Config
	parseConfig(raw, &c)
	h.mu.Lock()
	h.raw = append([]byte(nil), raw...)
	h.cfg = c
	h.mu.Unlock()
}

func (h *Host) cfgSnapshot() Config {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.cfg
}

// ───────────────────────────── 与页面通信 ─────────────────────────────

func jsQuote(s string) string {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(s)
	return strings.TrimRight(b.String(), "\n")
}

// emit 推送事件到页面（对应 Electron 的 webContents.send）。
func emit(channel string, payload any) {
	if ui == nil {
		return
	}
	b, err := json.Marshal(map[string]any{"t": "event", "channel": channel, "payload": payload})
	if err != nil {
		return
	}
	ui.Eval("window.__hostEmit && window.__hostEmit(" + jsQuote(string(b)) + ")")
}

func (h *Host) sendReply(id any, ok bool, result any, errMsg string) {
	m := map[string]any{"t": "reply", "id": id, "ok": ok}
	if ok {
		m["result"] = result
	} else {
		m["error"] = errMsg
	}
	b, _ := json.Marshal(m)
	ui.Eval("window.__hostEmit && window.__hostEmit(" + jsQuote(string(b)) + ")")
}

// callJS 由宿主向页面发起一次请求并等待结果（用于局域网配置页保存配置）。
func (h *Host) callJS(name string, args []any, timeout time.Duration) (json.RawMessage, error) {
	h.mu.Lock()
	h.callSeq++
	id := h.callSeq
	ch := make(chan callResult, 1)
	h.calls[id] = ch
	h.mu.Unlock()
	defer func() {
		h.mu.Lock()
		delete(h.calls, id)
		h.mu.Unlock()
	}()
	b, _ := json.Marshal(map[string]any{"t": "call", "id": id, "name": name, "args": args})
	ui.Eval("window.__hostEmit && window.__hostEmit(" + jsQuote(string(b)) + ")")
	select {
	case r := <-ch:
		if !r.OK {
			if r.Error == "" {
				r.Error = "页面处理失败"
			}
			return nil, errors.New(r.Error)
		}
		return r.Result, nil
	case <-time.After(timeout):
		return nil, errors.New("页面未响应")
	}
}

// HandleMessage 处理来自页面 webview.postMessage 的 JSON 字符串。
func (h *Host) HandleMessage(msg string) {
	var m struct {
		T      string            `json:"t"`
		ID     json.RawMessage   `json:"id"`
		Name   string            `json:"name"`
		Args   []json.RawMessage `json:"args"`
		OK     bool              `json:"ok"`
		Result json.RawMessage   `json:"result"`
		Error  string            `json:"error"`
	}
	if err := json.Unmarshal([]byte(msg), &m); err != nil {
		return
	}
	switch m.T {
	case "invoke":
		h.logInvoke(m.Name)
		go func() {
			res, err := h.Invoke(m.Name, m.Args)
			if err != nil {
				h.sendReply(rawID(m.ID), false, nil, err.Error())
			} else {
				h.sendReply(rawID(m.ID), true, res, "")
			}
		}()
	case "callReply":
		var id int
		_ = json.Unmarshal(m.ID, &id)
		h.mu.Lock()
		ch := h.calls[id]
		h.mu.Unlock()
		if ch != nil {
			ch <- callResult{OK: m.OK, Result: m.Result, Error: m.Error}
		}
	}
}

func rawID(r json.RawMessage) any {
	var f float64
	if err := json.Unmarshal(r, &f); err == nil {
		return int64(f)
	}
	return 0
}

// logInvoke 记录页面发来的桥调用名称（每个名称最多记 5 次，避免轮询刷屏），用于排查“界面卡在某一步”。
func (h *Host) logInvoke(name string) {
	h.invMu.Lock()
	if h.invCnt == nil {
		h.invCnt = map[string]int{}
	}
	h.invCnt[name]++
	n := h.invCnt[name]
	h.invMu.Unlock()
	if n <= 5 {
		h.logLine("INFO", "page", fmt.Sprintf("invoke %s (#%d)", name, n))
	} else if n == 6 {
		h.logLine("INFO", "page", fmt.Sprintf("invoke %s (后续同名的调用不再逐条记录)", name))
	}
}

// ───────────────────────────── 调用分发 ─────────────────────────────

func argString(args []json.RawMessage, i int) string {
	if i < len(args) {
		var s string
		_ = json.Unmarshal(args[i], &s)
		return s
	}
	return ""
}

func argBool(args []json.RawMessage, i int) bool {
	if i < len(args) {
		var v bool
		_ = json.Unmarshal(args[i], &v)
		return v
	}
	return false
}

func argFloat(args []json.RawMessage, i int) float64 {
	if i < len(args) {
		var v float64
		_ = json.Unmarshal(args[i], &v)
		return v
	}
	return 0
}

func argAny(args []json.RawMessage, i int) any {
	if i < len(args) {
		var v any
		_ = json.Unmarshal(args[i], &v)
		return v
	}
	return nil
}

// Invoke 执行页面的一个 window.mp.* 调用。
func (h *Host) Invoke(name string, args []json.RawMessage) (any, error) {
	switch name {
	// ── 配置 ──
	case "config:load":
		h.mu.Lock()
		raw := append([]byte(nil), h.raw...)
		h.mu.Unlock()
		if len(raw) == 0 {
			return nil, nil
		}
		return json.RawMessage(raw), nil
	case "config:save":
		if len(args) == 0 {
			return nil, errors.New("missing config")
		}
		if err := saveConfigRaw(args[0]); err != nil {
			h.logLine("ERROR", "config", "save failed: "+err.Error())
			return map[string]any{"ok": false, "error": err.Error()}, nil
		}
		h.applyConfig(args[0])
		return map[string]any{"ok": true}, nil
	case "sys:info":
		return ui.SysInfo(), nil
	case "log":
		h.logLine(argString(args, 0), argString(args, 1), argString(args, 2))
		return map[string]any{"ok": true}, nil
	case "qr:get":
		return getQrInfo(), nil

	// ── M3U 播放列表（本地文件 / 订阅链接） ──
	case "m3u:pick-file":
		path, err := pickM3UFile()
		if err != nil {
			return map[string]any{"ok": false, "error": err.Error()}, nil
		}
		return map[string]any{"ok": true, "path": path}, nil
	case "m3u:read-file":
		path := strings.TrimSpace(argString(args, 0))
		if path == "" {
			return map[string]any{"ok": false, "error": "未指定文件路径"}, nil
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return map[string]any{"ok": false, "error": err.Error()}, nil
		}
		if len(data) > 16<<20 {
			return map[string]any{"ok": false, "error": "M3U 文件过大（超过 16 MB）"}, nil
		}
		text := strings.TrimPrefix(string(data), "\ufeff")
		h.logLine("INFO", "M3U", fmt.Sprintf("read local file %s (%d bytes)", path, len(data)))
		return map[string]any{"ok": true, "text": text, "source": path}, nil

	// ── 播放（mpv） ──
	case "mpv:play":
		var req map[string]any
		if len(args) > 0 {
			_ = json.Unmarshal(args[0], &req)
		}
		if req == nil || fmt.Sprint(req["url"]) == "" {
			return map[string]any{"ok": false, "error": "无效的播放地址"}, nil
		}
		ui.SetTransparent(true)
		return h.mpv.StartPlayback(req), nil
	case "mpv:stop":
		h.mpv.StopAll()
		return map[string]any{"ok": true}, nil
	case "mpv:pause":
		if err := h.mpv.withMpv(func(c *MpvCtrl) error { return c.SetProperty("pause", argBool(args, 0)) }); err != nil {
			return map[string]any{"ok": false, "error": err.Error()}, nil
		}
		return map[string]any{"ok": true}, nil
	case "mpv:seek":
		t := argFloat(args, 0)
		if t < 0 {
			t = 0
		}
		if err := h.mpv.withMpv(func(c *MpvCtrl) error { return c.SetProperty("time-pos", t) }); err != nil {
			return map[string]any{"ok": false, "error": err.Error()}, nil
		}
		return map[string]any{"ok": true}, nil
	case "mpv:set-volume":
		h.mpv.applyVolume(argFloat(args, 0))
		return map[string]any{"ok": true}, nil
	case "mpv:set-brightness":
		h.mpv.applyBrightness(argFloat(args, 0))
		return map[string]any{"ok": true}, nil
	case "mpv:set-scale":
		h.mpv.applyScale(int(argFloat(args, 0)))
		return map[string]any{"ok": true}, nil
	case "mpv:set-audio":
		id := argAny(args, 0)
		if id == nil {
			id = "auto"
		}
		if err := h.mpv.withMpv(func(c *MpvCtrl) error { return c.SetProperty("aid", id) }); err != nil {
			return map[string]any{"ok": false, "error": err.Error()}, nil
		}
		return map[string]any{"ok": true}, nil
	case "mpv:set-subtitle":
		id := argAny(args, 0)
		if id == nil {
			id = "no"
		}
		if err := h.mpv.withMpv(func(c *MpvCtrl) error { return c.SetProperty("sid", id) }); err != nil {
			return map[string]any{"ok": false, "error": err.Error()}, nil
		}
		return map[string]any{"ok": true}, nil
	case "mpv:get-state":
		return h.mpv.State(), nil
	case "mpv:get-logs":
		return h.mpv.Logs(), nil
	case "mpv:reload":
		if r, ok := h.mpv.Reload(); !ok {
			_ = r
			return map[string]any{"ok": false}, nil
		} else {
			return r, nil
		}

	// ── 窗口 ──
	case "window:toggle-fullscreen":
		return ui.ToggleFullscreen(), nil
	case "window:is-fullscreen":
		return ui.IsFullscreen(), nil
	case "window:minimize":
		ui.Minimize()
		return map[string]any{"ok": true}, nil
	case "window:close":
		ui.Close()
		return map[string]any{"ok": true}, nil
	case "window:enter-pip":
		return ui.EnterPip(), nil
	case "window:exit-pip":
		return ui.ExitPip(), nil
	case "window:set-pip-enabled":
		ui.SetPipEnabled(argBool(args, 0))
		return map[string]any{"ok": true}, nil
	case "app:quit":
		ui.Quit()
		return map[string]any{"ok": true}, nil
	case "app:set-auto-start":
		if err := ui.SetAutoStart(argBool(args, 0)); err != nil {
			return map[string]any{"ok": false, "error": err.Error()}, nil
		}
		return map[string]any{"ok": true}, nil
	case "http:request":
		return h.doHTTPRequest(args)

	case "app:open-external":
		url := argString(args, 0)
		if strings.HasPrefix(strings.ToLower(url), "http://") || strings.HasPrefix(strings.ToLower(url), "https://") {
			ui.OpenExternal(url)
		}
		return map[string]any{"ok": true}, nil
	case "app:open-logs":
		// 打开日志文件夹（%APPDATA%\MediaPlayer\logs，含 shell.log / mpv.log）
		dir := filepath.Join(configDir(), "logs")
		_ = os.MkdirAll(dir, 0o755)
		ui.OpenExternal(dir + string(os.PathSeparator))
		return map[string]any{"ok": true, "path": dir}, nil
	case "app:get-about":
		return ui.About(argString(args, 0)), nil
	}
	return nil, fmt.Errorf("unknown method: %s", name)
}

// ───────────────────────────── 日志 ─────────────────────────────

func (h *Host) logLine(level, tag, msg string) {
	line := fmt.Sprintf("[%s] [%s] [%s] %s", time.Now().Format(time.RFC3339), level, tag, msg)
	log.Println(line)
	// 诊断日志：无论设置是否开启都写入 logs/shell.log（启动、界面加载、mpv 启停等关键事件），便于排查问题
	func() {
		h.logMu.Lock()
		defer h.logMu.Unlock()
		dir := filepath.Join(configDir(), "logs")
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return
		}
		path := filepath.Join(dir, "shell.log")
		if st, err := os.Stat(path); err == nil && st.Size() > 2<<20 {
			_ = os.Remove(path)
		}
		if f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644); err == nil {
			_, _ = f.WriteString(line + "\n")
			_ = f.Close()
		}
	}()
	if h.cfgSnapshot().Prefs.EnableLog {
		h.logMu.Lock()
		defer h.logMu.Unlock()
		day := time.Now().Format("2006-01-02")
		if h.logFile == nil || h.logDay != day {
			dir := filepath.Join(configDir(), "logs")
			_ = os.MkdirAll(dir, 0o755)
			if h.logFile != nil {
				_ = h.logFile.Close()
			}
			f, err := os.OpenFile(filepath.Join(dir, "log_"+day+".txt"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
			if err == nil {
				h.logFile = f
				h.logDay = day
			}
		}
		if h.logFile != nil {
			_, _ = h.logFile.WriteString(line + "\n")
		}
	}
}

func runtimePlatform() string {
	if runtime.GOOS == "windows" {
		return "win32"
	}
	return runtime.GOOS
}

// doHTTPRequest 由 Go 侧代发业务 API 请求，避免 file:// 页面直连 http(s) 受 CORS 限制。
func (h *Host) doHTTPRequest(args []json.RawMessage) (any, error) {
	var req struct {
		URL       string            `json:"url"`
		Method    string            `json:"method"`
		Headers   map[string]string `json:"headers"`
		Body      string            `json:"body"`
		TimeoutMs int               `json:"timeoutMs"`
	}
	if len(args) > 0 {
		_ = json.Unmarshal(args[0], &req)
	}
	u, err := url.Parse(strings.TrimSpace(req.URL))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return map[string]any{"ok": false, "status": 0, "error": "无效的请求地址"}, nil
	}
	method := strings.ToUpper(strings.TrimSpace(req.Method))
	if method == "" {
		method = "GET"
	}
	timeout := time.Duration(req.TimeoutMs) * time.Millisecond
	if timeout <= 0 {
		timeout = 20 * time.Second
	}
	if timeout > 90*time.Second {
		timeout = 90 * time.Second
	}
	var bodyReader io.Reader
	if req.Body != "" {
		bodyReader = strings.NewReader(req.Body)
	}
	httpReq, err := http.NewRequest(method, u.String(), bodyReader)
	if err != nil {
		return map[string]any{"ok": false, "status": 0, "error": err.Error()}, nil
	}
	hasUA := false
	for k, v := range req.Headers {
		if strings.EqualFold(k, "User-Agent") {
			hasUA = true
		}
		if strings.EqualFold(k, "Host") || strings.EqualFold(k, "Content-Length") {
			continue
		}
		httpReq.Header.Set(k, v)
	}
	if !hasUA {
		httpReq.Header.Set("User-Agent", DefaultUA)
	}
	client := &http.Client{Timeout: timeout}
	resp, err := client.Do(httpReq)
	if err != nil {
		h.logLine("WARN", "http", method+" "+u.String()+" -> "+err.Error())
		return map[string]any{"ok": false, "status": 0, "error": err.Error()}, nil
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 16<<20))
	if err != nil {
		return map[string]any{"ok": false, "status": resp.StatusCode, "error": err.Error()}, nil
	}
	// 有些站点直接以 .gz 文件提供 XMLTV 节目单（Content-Encoding 为空），这里按魔数解压；
	// HTTP 层的 Content-Encoding: gzip 已由 Go 的 Transport 自动处理。
	if len(data) > 2 && data[0] == 0x1f && data[1] == 0x8b {
		if zr, zerr := gzip.NewReader(bytes.NewReader(data)); zerr == nil {
			if plain, rerr := io.ReadAll(io.LimitReader(zr, 64<<20)); rerr == nil {
				data = plain
			}
			_ = zr.Close()
		}
	}
	out := map[string]any{
		"ok":     resp.StatusCode >= 200 && resp.StatusCode < 300,
		"status": resp.StatusCode,
		"text":   string(data),
		"json":   nil,
	}
	var parsed any
	if len(data) > 0 && json.Unmarshal(data, &parsed) == nil {
		out["json"] = parsed
	}
	return out, nil
}
