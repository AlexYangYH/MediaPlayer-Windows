package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"
)

// probeResult 记录非直连流（服务端代理 / 回看）交给 mpv 前的预检结果。
type probeResult struct {
	URL     string
	Status  int
	CT      string
	Body    string
	Message string // 从 JSON 响应里解析出的 message/error 字段
	PlayURL string // 从 JSON 响应里解析出的可用播放地址（若有）
	Err     string
}

type mpvOpts struct {
	HwdecMode   int  `json:"hwdecMode"`
	VoPref      int  `json:"voPref"`
	Passthrough bool `json:"passthrough"`
	CacheMs     int  `json:"cacheMs"`
}

type mpvTrack struct {
	Index  int    `json:"index"`
	ID     any    `json:"id"`
	Label  string `json:"label"`
	Lang   string `json:"lang"`
	Codec  string `json:"codec"`
	Active bool   `json:"active"`
}

type mpvTracks struct {
	Audio []mpvTrack `json:"audio"`
	Sub   []mpvTrack `json:"sub"`
}

type mediaState struct {
	Loaded          bool      `json:"loaded"`
	Started         bool      `json:"started"`
	Connecting      bool      `json:"connecting"`
	Duration        float64   `json:"duration"`
	TimePos         float64   `json:"timePos"`
	Paused          bool      `json:"paused"`
	Tracks          mpvTracks `json:"tracks"`
	Info            string    `json:"info"`
	lastTimeSent    time.Time
	lastErrorDetail string
}

// MpvHost 管理 mpv 进程生命周期、事件与属性，对应 Electron 版 main.js 的 “mpv 播放核心” 一节。
type MpvHost struct {
	h *Host

	mu          sync.Mutex
	ctrl        *MpvCtrl
	runningOpts *mpvOpts
	ready       bool
	lastPlay    map[string]any
	logs        []string
	spawnSeq    int
	media       mediaState
	winHandle   string // Windows: --wid 的 HWND（十进制字符串）
	appQuitting bool
	mediaMu     sync.Mutex
	playMu      sync.Mutex // 串行化 StartPlayback，避免并发播放请求互相把 mpv 顶掉（superseded）

	lastAspect atomic.Uint64 // math.Float64bits(当前视频画面宽高比 video-params/aspect)
	probeMu    sync.Mutex
	lastProbe  *probeResult // 最近一次非直连流的预检结果
}

func newMpvHost(h *Host) *MpvHost {
	m := &MpvHost{h: h}
	m.media.Tracks = mpvTracks{Audio: []mpvTrack{}, Sub: []mpvTrack{}}
	return m
}

func jsonNum(v any) float64 {
	switch n := v.(type) {
	case float64:
		return n
	case int:
		return float64(n)
	case int64:
		return float64(n)
	case json.Number:
		f, _ := n.Float64()
		return f
	}
	return 0
}

func jsonInt(v any) int {
	switch n := v.(type) {
	case float64:
		return int(n)
	case int:
		return n
	case int64:
		return int(n)
	case json.Number:
		i, _ := n.Int64()
		return int(i)
	}
	return 0
}

func jsonStr(v any) string {
	if s, ok := v.(string); ok {
		return s
	}
	if v == nil {
		return ""
	}
	return fmt.Sprint(v)
}

func (m *MpvHost) setWinHandle(h string) {
	m.mu.Lock()
	m.winHandle = h
	m.mu.Unlock()
}

// CurrentPID 返回当前 mpv 进程 PID（0 表示未运行）。
func (m *MpvHost) CurrentPID() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.ctrl == nil {
		return 0
	}
	return m.ctrl.Pid
}

// mpvPostEvent 由平台层设置：mpv 起播/切换后用于把 mpv 子窗口压到 UI 层之下。
var mpvPostEvent func(kind string)

func (m *MpvHost) current() *MpvCtrl {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.ctrl
}

func (m *MpvHost) isCurrent(c *MpvCtrl) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return c != nil && m.ctrl == c
}

func (m *MpvHost) withMpv(fn func(c *MpvCtrl) error) error {
	c := m.current()
	if c == nil {
		return errors.New("mpv not running")
	}
	return fn(c)
}

// ───────────────────────────── 状态 ─────────────────────────────

func (m *MpvHost) resetMedia() {
	m.mediaMu.Lock()
	defer m.mediaMu.Unlock()
	m.media.Loaded = false
	m.media.Started = false
	m.media.Connecting = false
	m.media.Paused = false
	m.media.Duration = 0
	m.media.TimePos = 0
	m.media.Tracks = mpvTracks{Audio: []mpvTrack{}, Sub: []mpvTrack{}}
	m.media.Info = ""
	m.media.lastTimeSent = time.Time{}
	m.media.lastErrorDetail = ""
}

func (m *MpvHost) State() map[string]any {
	m.mediaMu.Lock()
	ms := m.media
	m.mediaMu.Unlock()
	m.mu.Lock()
	ctrl := m.ctrl
	opts := m.runningOpts
	logsLen := len(m.logs)
	_ = logsLen
	m.mu.Unlock()
	var running bool
	if ctrl != nil {
		ctrl.mu.Lock()
		running = ctrl.connected
		ctrl.mu.Unlock()
	}
	return map[string]any{
		"loaded":          ms.Loaded,
		"started":         ms.Started,
		"connecting":      ms.Connecting,
		"duration":        ms.Duration,
		"timePos":         ms.TimePos,
		"paused":          ms.Paused,
		"tracks":          ms.Tracks,
		"info":            ms.Info,
		"lastErrorDetail": ms.lastErrorDetail,
		"mpvRunning":      ctrl != nil && running,
		"opts":            opts,
	}
}

func (m *MpvHost) Logs() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []string{}
	if len(m.logs) > 30 {
		return append(out, m.logs[len(m.logs)-30:]...)
	}
	return append(out, m.logs...)
}

func (m *MpvHost) pushLog(line string) {
	m.mu.Lock()
	m.logs = append(m.logs, line)
	if len(m.logs) > 60 {
		m.logs = m.logs[len(m.logs)-60:]
	}
	m.mu.Unlock()
	if m.h.cfgSnapshot().Prefs.EnableLog {
		m.h.logLine("INFO", "mpv", line)
	}
}

// ───────────────────────────── mpv 启动参数 ─────────────────────────────

func mpvBinPath() string {
	if p := os.Getenv("MPV_PATH"); p != "" {
		return p
	}
	if runtime.GOOS == "windows" {
		exe, err := os.Executable()
		if err == nil {
			dir := filepath.Dir(exe)
			for _, cand := range []string{
				filepath.Join(dir, "resources", "mpv", "mpv.exe"),
				filepath.Join(dir, "mpv", "mpv.exe"),
			} {
				if _, err := os.Stat(cand); err == nil {
					return cand
				}
			}
			return filepath.Join(dir, "resources", "mpv", "mpv.exe")
		}
	}
	return "mpv"
}

func mpvLogPath() string { return filepath.Join(configDir(), "logs", "mpv.log") }

// dumpTail 把文件末尾最多 maxBytes 字节按行回调，用于把 mpv.log 摘录进 shell.log。
func dumpTail(path string, maxBytes int, fn func(string)) {
	b, err := os.ReadFile(path)
	if err != nil || len(b) == 0 {
		fn("(" + path + " 不存在或为空: " + fmt.Sprint(err) + ")")
		return
	}
	if len(b) > maxBytes {
		b = b[len(b)-maxBytes:]
		if i := strings.IndexByte(string(b), '\n'); i >= 0 && i+1 < len(b) {
			b = b[i+1:]
		}
	}
	for _, ln := range strings.Split(string(b), "\n") {
		ln = strings.TrimRight(ln, "\r")
		if strings.TrimSpace(ln) != "" {
			fn(ln)
		}
	}
}

func (m *MpvHost) buildArgs(opts mpvOpts, ipcPath string) []string {
	cfg := m.h.cfgSnapshot()
	hwdec := "auto-safe"
	if opts.HwdecMode == 1 {
		hwdec = "auto"
	} else if opts.HwdecMode == 2 {
		hwdec = "no"
	}
	vo := "gpu-next"
	if opts.VoPref == 2 {
		vo = "gpu"
	}
	vol := int(math.Round(math.Max(0, math.Min(130, cfg.Prefs.Volume))))
	args := []string{
		"--no-config",
		"--idle=yes",
		"--force-window=yes",
		"--keep-open=no",
		"--input-default-bindings=no",
		"--osc=no",
		"--osd-level=0",
		"--osd-on-seek=no",
		"--osd-bar=no",
		"--msg-level=all=warn",
		"--title=" + AppName,
		"--hwdec=" + hwdec,
		"--vo=" + vo,
		"--sub-auto=no",
		"--audio-file-auto=no",
		"--save-position-on-quit=no",
		"--resume-playback=no",
		"--network-timeout=15",
		// 关闭 yt-dlp 钩子：网络流打不开时 mpv 会去尝试启动 yt-dlp 并把 stderr 报成错误，
		// 既拖慢失败反馈又会把真正的 HTTP/HLS 原因淹没掉
		"--ytdl=no",
		"--stream-lavf-o=reconnect=1,reconnect_streamed=1,reconnect_delay_max=3",
		"--cache=yes",
		"--demuxer-max-bytes=64MiB",
		"--demuxer-max-back-bytes=16MiB",
		"--volume=" + strconv.Itoa(vol),
		"--volume-max=130",
		"--input-ipc-server=" + ipcPath,
		// 把 mpv 自己的日志写到 %APPDATA%\MediaPlayer\logs\mpv.log，
		// shell.log 里的 mpv-diag 会摘录它，方便定位 mpv 端卡住/无响应。
		"--log-file=" + mpvLogPath(), // 该版本 mpv 不支持 --log-file-level（传了会直接以 code=1 退出），日志级别沿用 --msg-level
	}
	if opts.CacheMs > 0 {
		secs := math.Max(0.5, float64(opts.CacheMs)/1000)
		args = append(args, fmt.Sprintf("--cache-secs=%.2f", secs))
	}
	if opts.Passthrough {
		args = append(args, "--audio-spdif=ac3,eac3,dts,dts-hd,truehd")
	}
	m.mu.Lock()
	wid := m.winHandle
	m.mu.Unlock()
	if runtime.GOOS == "windows" && wid != "" {
		args = append(args, "--wid="+wid)
	} else if ao := os.Getenv("MPV_AO"); ao != "" {
		args = append(args, "--ao="+ao)
	}
	if extra := os.Getenv("MPV_EXTRA_ARGS"); extra != "" {
		args = append(args, strings.Fields(extra)...)
	}
	return args
}

// ───────────────────────────── 生命周期 ─────────────────────────────

func (m *MpvHost) ensure(opts mpvOpts) (*MpvCtrl, error) {
	m.mu.Lock()
	if m.ctrl != nil && m.runningOpts != nil && *m.runningOpts == opts && m.ready {
		c := m.ctrl
		m.mu.Unlock()
		m.h.logLine("INFO", "MPV", fmt.Sprintf("复用已运行的 mpv pid=%d", c.Pid))
		return c, nil
	}
	old := m.ctrl
	m.spawnSeq++
	seq := m.spawnSeq
	m.ctrl = nil
	m.ready = false
	o := opts
	m.runningOpts = &o
	m.mediaMu.Lock()
	m.media.Loaded = false
	m.media.Started = false
	m.media.Connecting = false
	m.media.Duration = 0
	m.media.TimePos = 0
	m.media.Paused = false
	m.media.Tracks = mpvTracks{Audio: []mpvTrack{}, Sub: []mpvTrack{}}
	m.media.Info = ""
	m.media.lastErrorDetail = ""
	m.mediaMu.Unlock()
	m.mu.Unlock()
	if old != nil {
		m.h.logLine("INFO", "MPV", "销毁旧 mpv 实例后重新启动")
		old.Destroy()
	}

	ipc := mpvIPCPath()
	_ = os.MkdirAll(filepath.Join(configDir(), "logs"), 0o755)
	_ = os.Remove(mpvLogPath())
	args := m.buildArgs(opts, ipc)
	c := NewMpvCtrl(mpvBinPath(), args, ipc)
	c.OnStderr = func(line string) { m.pushLog(line); m.h.logLine("WARN", "mpv-stderr", line) }
	c.OnLog = func(level, msg string) { m.h.logLine(level, "mpvctl", msg) }
	c.OnEvent = func(ev map[string]any) { m.onEvent(c, ev) }
	c.OnProp = func(name string, data any) { m.onProp(c, name, data) }
	c.OnExit = func(code int, detail string) { m.onExit(c, code, detail) }

	m.mu.Lock()
	if m.spawnSeq != seq {
		m.mu.Unlock()
		c.Destroy()
		return nil, errors.New("superseded")
	}
	m.ctrl = c
	m.mu.Unlock()

	err := c.Start()
	if err == nil {
		// 订阅/日志开关都用“只发不等”，即使 mpv 无响应也不会把启动流程拖住。
		for _, p := range []string{"time-pos", "duration", "pause", "track-list", "paused-for-cache", "video-params/aspect"} {
			c.Observe(p)
		}
		if serr := c.SendAsync([]any{"request_log_messages", "warn"}); serr != nil {
			m.h.logLine("WARN", "MPV", "request_log_messages: "+serr.Error())
		}
		// 探针：明确要一次 mpv-version 回复，并用它判断 mpv 的 IPC 是否真的在应答。
		if serr := c.SendAsync([]any{"get_property", "mpv-version"}); serr != nil {
			m.h.logLine("WARN", "MPV", "probe get_property mpv-version: "+serr.Error())
		}
		go func(c *MpvCtrl) {
			time.Sleep(6 * time.Second)
			if c.Replied() {
				m.h.logLine("INFO", "mpv-diag", "mpv IPC 应答正常（6 秒内已收到回复）")
				return
			}
			m.h.logLine("WARN", "mpv-diag", "mpv 启动 6 秒后仍没有任何 IPC 回复，mpv.log 末尾如下：")
			dumpTail(mpvLogPath(), 8000, func(line string) { m.h.logLine("WARN", "mpv-diag", line) })
		}(c)
	}
	if err != nil {
		m.mu.Lock()
		if m.ctrl == c {
			m.ctrl = nil
			m.runningOpts = nil
			m.ready = false
		}
		m.mu.Unlock()
		c.Destroy()
		return nil, err
	}
	m.mu.Lock()
	if m.spawnSeq != seq || m.ctrl != c {
		m.mu.Unlock()
		c.Destroy()
		return nil, errors.New("superseded")
	}
	m.ready = true
	m.mu.Unlock()
	if mpvPostEvent != nil {
		mpvPostEvent("spawned")
	}
	return c, nil
}

// headersMap 把自定义头（JSON 字符串或对象）与附加头合并成键值表。
func headersMap(custom any, extra map[string]string) map[string]string {
	obj := map[string]any{}
	switch v := custom.(type) {
	case string:
		if strings.TrimSpace(v) != "" {
			var parsed map[string]any
			if json.Unmarshal([]byte(v), &parsed) == nil && parsed != nil {
				obj = parsed
			}
		}
	case map[string]any:
		obj = v
	}
	merged := map[string]string{}
	for k, v := range obj {
		if k == "" || v == nil || fmt.Sprint(v) == "" {
			continue
		}
		merged[k] = fmt.Sprint(v)
	}
	for k, v := range extra {
		if k == "" || v == "" {
			continue
		}
		merged[k] = v
	}
	return merged
}

func headersToMpv(custom any, extra map[string]string) string {
	merged := headersMap(custom, extra)
	keys := make([]string, 0, len(merged))
	for k := range merged {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	parts := make([]string, 0, len(keys))
	for _, k := range keys {
		parts = append(parts, k+": "+merged[k])
	}
	return strings.Join(parts, ",")
}

func clipRunes(s string, max int) string {
	if utf8.RuneCountInString(s) <= max {
		return s
	}
	r := []rune(s)
	return string(r[:max]) + "…"
}

// jsonMessage 从任意 JSON 结构里找 message/msg/error 之类的说明文字。
func jsonMessage(v any) string {
	switch t := v.(type) {
	case map[string]any:
		for _, k := range []string{"message", "msg", "error", "errMsg", "error_msg", "err"} {
			if s, ok := t[k].(string); ok && strings.TrimSpace(s) != "" {
				return strings.TrimSpace(s)
			}
		}
		for _, k := range []string{"data", "detail", "result", "error"} {
			if s := jsonMessage(t[k]); s != "" {
				return s
			}
		}
	case []any:
		for _, it := range t {
			if s := jsonMessage(it); s != "" {
				return s
			}
		}
	}
	return ""
}

func isHTTPURL(s string) bool {
	l := strings.ToLower(strings.TrimSpace(s))
	return strings.HasPrefix(l, "http://") || strings.HasPrefix(l, "https://")
}

// jsonPlayURL 在服务端返回的 JSON 里寻找可播放地址（url / play_url / stream_url / data 等字段）。
func jsonPlayURL(v any) string {
	switch t := v.(type) {
	case map[string]any:
		for _, k := range []string{"url", "play_url", "playUrl", "stream_url", "streamUrl", "playable_url", "playAddr", "src"} {
			if s, ok := t[k].(string); ok && isHTTPURL(s) {
				return strings.TrimSpace(s)
			}
		}
		for _, k := range []string{"data", "result", "stream", "catchup", "play"} {
			if s := jsonPlayURL(t[k]); s != "" {
				return s
			}
		}
	case string:
		if isHTTPURL(t) {
			return strings.TrimSpace(t)
		}
	}
	return ""
}

// probeStream 在把非直连地址（服务端代理 / 回看）交给 mpv 之前，由 Go 侧先发一次轻量 GET 预检：
// 把 HTTP 状态、Content-Type、响应体前 ~400 字符写进 shell.log；
// 如果服务端返回 JSON（而不是媒体流），解析出 message（界面会提示给用户）和可能携带的播放地址。
// 预检失败不影响后续正常播放（继续交给 mpv）。
func probeStream(url, ua string, headers map[string]string) *probeResult {
	res := &probeResult{URL: url}
	client := &http.Client{Timeout: 5 * time.Second}
	req, err := http.NewRequest("GET", url, nil)
	if err != nil {
		res.Err = err.Error()
		return res
	}
	if ua != "" {
		req.Header.Set("User-Agent", ua)
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	req.Header.Set("Range", "bytes=0-2047")
	resp, err := client.Do(req)
	if err != nil {
		res.Err = err.Error()
		return res
	}
	defer resp.Body.Close()
	res.Status = resp.StatusCode
	res.CT = resp.Header.Get("Content-Type")
	buf := make([]byte, 2048)
	n, _ := io.ReadFull(resp.Body, buf)
	body := string(buf[:n])
	res.Body = clipRunes(strings.Join(strings.Fields(body), " "), 400)
	trimmed := strings.TrimSpace(body)
	ctLower := strings.ToLower(res.CT)
	if strings.HasPrefix(trimmed, "{") || strings.HasPrefix(trimmed, "[") || strings.Contains(ctLower, "json") {
		var parsed any
		if json.Unmarshal([]byte(trimmed), &parsed) == nil {
			res.Message = jsonMessage(parsed)
			res.PlayURL = jsonPlayURL(parsed)
		}
	}
	return res
}

func (m *MpvHost) setProbe(p *probeResult) {
	m.probeMu.Lock()
	m.lastProbe = p
	m.probeMu.Unlock()
}

func (m *MpvHost) getProbe() *probeResult {
	m.probeMu.Lock()
	defer m.probeMu.Unlock()
	return m.lastProbe
}

// LastAspect 返回 mpv 最近一次上报的视频画面宽高比（未知返回 0）。
func (m *MpvHost) LastAspect() float64 {
	b := m.lastAspect.Load()
	if b == 0 {
		return 0
	}
	return math.Float64frombits(b)
}

// playbackUserAgent 计算本次播放传给 mpv 的 User-Agent。
// 非直连（服务端代理 / 回看）时把 token 以 “(Token=<access_token>)” 形式附在 UA 末尾：
// 服务端流接口（/api/v1/stream/proxy/*、/api/v1/stream/catchup/*）除 Authorization 头外也认这种写法
// （安卓 VLC 内核就是这么做的）。这样即使 mpv 在 HLS 子请求上没有带上 Authorization 头，也能通过认证。
// 直连第三方地址绝不附带 token。
func playbackUserAgent(baseUA string, isDirect bool, token string) string {
	if baseUA == "" {
		baseUA = DefaultUA
	}
	if !isDirect && token != "" && !strings.Contains(baseUA, "(Token=") {
		baseUA = baseUA + " (Token=" + token + ")"
	}
	return baseUA
}

// StartPlayback 处理一次播放请求（对应 main.js 的 startMpvPlayback）。
func (m *MpvHost) StartPlayback(req map[string]any) map[string]any {
	m.playMu.Lock()
	defer m.playMu.Unlock()
	opts := mpvOpts{
		HwdecMode:   jsonInt(req["hwdecMode"]),
		VoPref:      jsonInt(req["voPref"]),
		Passthrough: req["passthrough"] == true,
		CacheMs:     jsonInt(req["cacheMs"]),
	}
	m.mu.Lock()
	m.lastPlay = req
	m.mu.Unlock()
	m.h.logLine("INFO", "MPV", fmt.Sprintf("play request url=%s hwdec=%d vo=%d cache=%d", jsonStr(req["url"]), opts.HwdecMode, opts.VoPref, opts.CacheMs))
	ctrl, err := m.ensure(opts)
	if err != nil {
		m.h.logLine("ERROR", "MPV", "启动 mpv 失败: "+err.Error())
		return map[string]any{"ok": false, "error": "无法启动播放器：" + err.Error()}
	}
	m.resetMedia()
	m.lastAspect.Store(0) // 新视频的宽高比要等 mpv 加载后上报，避免沿用上一个频道的比例去改窗口
	m.mediaMu.Lock()
	m.media.Connecting = true
	m.mediaMu.Unlock()

	cfg := m.h.cfgSnapshot()
	isDirect := req["isDirect"] == true
	ua := playbackUserAgent(jsonStr(req["userAgent"]), isDirect, cfg.AccessToken)
	var extra map[string]string
	if !isDirect {
		extra = map[string]string{"Authorization": "Bearer " + cfg.AccessToken}
	}
	playURL := jsonStr(req["url"])
	// 回看（服务端 catchup 接口）：先用 Go 侧预检一次，拿到状态码 / 响应头 / 响应体写日志；
	// 如果服务端返回的是 JSON（说明不是媒体流，而是业务提示或携带了真实播放地址），
	// 把 message 记下来用于界面提示，并优先使用 JSON 里给出的播放地址。
	// 普通直播代理流已稳定工作，不做额外预检，避免给上游/服务端增加一次多余连接。
	if !isDirect && strings.Contains(strings.ToLower(playURL), "/catchup") {
		pr := probeStream(playURL, ua, headersMap(req["customHeaders"], extra))
		if pr.Err != "" {
			m.h.logLine("WARN", "MPV", fmt.Sprintf("probe GET %s failed: %s", playURL, pr.Err))
		} else {
			m.h.logLine("INFO", "MPV", fmt.Sprintf("probe GET %s -> status=%d ct=%q body=%q message=%q playUrl=%q", playURL, pr.Status, pr.CT, pr.Body, pr.Message, pr.PlayURL))
		}
		m.setProbe(pr)
		if pr.PlayURL != "" && pr.PlayURL != playURL {
			m.h.logLine("INFO", "MPV", "probe: 服务端返回 JSON 中带有播放地址，改用该地址播放: "+pr.PlayURL)
			playURL = pr.PlayURL
		}
	} else {
		m.setProbe(nil)
	}
	m.setMpvOption(ctrl, "user-agent", ua)
	headers := headersToMpv(req["customHeaders"], extra)
	if headers != "" {
		m.setMpvOption(ctrl, "http-header-fields", headers)
	}
	startVal := "none"
	if st := jsonNum(req["startTime"]); st > 0 {
		startVal = strconv.FormatFloat(st, 'f', -1, 64)
	}
	// 每次开始新播放都显式重置 start/pause：避免上一次点播/回看遗留的起播点或暂停状态影响新流（返回直播时尤其明显）
	m.setMpvOption(ctrl, "start", startVal)
	if err := ctrl.SetProperty("pause", false); err != nil {
		m.h.logLine("WARN", "MPV", "reset pause failed: "+err.Error())
	}
	// 日志里只记录头字段名，不打印 token
	headerNames := make([]string, 0, 2)
	if headers != "" {
		for _, kv := range strings.Split(headers, ",") {
			if i := strings.Index(kv, ":"); i > 0 {
				headerNames = append(headerNames, strings.TrimSpace(kv[:i]))
			}
		}
	}
	m.h.logLine("INFO", "MPV", fmt.Sprintf("stream opts: direct=%v auth=%v headers=%v start=%s", req["isDirect"] == true, len(cfg.AccessToken) > 0, headerNames, startVal))
	m.applyVolume(cfg.Prefs.Volume)
	m.applyBrightness(cfg.Prefs.Brightness)
	m.applyScale(cfg.Prefs.ScaleMode)
	if ctrl != m.current() {
		m.h.logLine("WARN", "MPV", "播放器已切换，放弃本次 loadfile")
		return map[string]any{"ok": false, "error": "播放器已切换"}
	}
	if _, err := ctrl.Send([]any{"loadfile", playURL, "replace"}, 8*time.Second); err != nil {
		m.h.logLine("WARN", "MPV", "loadfile 指令失败: "+err.Error())
		return map[string]any{"ok": false, "error": err.Error()}
	}
	m.h.logLine("INFO", "MPV", fmt.Sprintf("loadfile %s (hwdec=%d vo=%d cache=%d)", playURL, opts.HwdecMode, opts.VoPref, opts.CacheMs))
	return map[string]any{"ok": true}
}

// StopAll 停止播放并清空最近播放请求。
func (m *MpvHost) StopAll() {
	m.mu.Lock()
	m.lastPlay = nil
	m.mu.Unlock()
	m.resetMedia()
	m.mediaMu.Lock()
	m.media.Connecting = false
	m.mediaMu.Unlock()
	if c := m.current(); c != nil {
		_, _ = c.Send([]any{"stop"}, 8*time.Second)
	}
}

// Reload 用新配置重播最近一次播放请求（返回 (结果, 是否有最近请求)）。
func (m *MpvHost) Reload() (map[string]any, bool) {
	m.mu.Lock()
	lp := m.lastPlay
	m.mu.Unlock()
	if lp == nil {
		return nil, false
	}
	return m.StartPlayback(lp), true
}

// setMpvOption 设置一个 mpv 选项。mpv 0.30+ 把所有选项也挂在 options/ 属性树下（运行期可改），
// 而 user-agent / http-header-fields / start 这类选项并不直接是顶层属性，所以先试 options/<name>，
// 失败再退回直接属性名，并把两边都失败的情况写进 shell.log，方便排查（回看需要 Authorization 头）。
func (m *MpvHost) setMpvOption(c *MpvCtrl, name string, value any) {
	if c == nil {
		return
	}
	err := c.SetProperty("options/"+name, value)
	if err == nil {
		return
	}
	perr := c.SetProperty(name, value)
	if perr != nil {
		m.h.logLine("WARN", "MPV", fmt.Sprintf("set option %s failed: options/%s -> %v; %s -> %v", name, name, err, name, perr))
		return
	}
	m.h.logLine("INFO", "MPV", fmt.Sprintf("set option %s via plain property name (options/%s failed: %v)", name, name, err))
}

func (m *MpvHost) applyScale(mode int) {
	c := m.current()
	if c == nil {
		return
	}
	sets := [][2]any{{"panscan", 0}, {"video-zoom", 0}, {"video-aspect-override", "no"}}
	switch mode {
	case 5:
		sets = append(sets, [2]any{"panscan", 1.0})
	case 1:
		sets = append(sets, [2]any{"video-aspect-override", "16:9"})
	case 4:
		sets = append(sets, [2]any{"video-aspect-override", "16:10"})
	case 3:
		sets = append(sets, [2]any{"video-aspect-override", "4:3"})
	case 2:
		sets = append(sets, [2]any{"video-zoom", 0.25})
	}
	for _, kv := range sets {
		if err := c.SetProperty(kv[0].(string), kv[1]); err != nil {
			m.h.logLine("WARN", "MPV", fmt.Sprintf("applyScale(%d) set %s=%v failed: %v", mode, kv[0], kv[1], err))
		}
	}
	// 目标比例确定后让窗口贴合该比例（原始比例用 mpv 上报的实际比例；强制比例用固定值），消除窗口内黑边
	if ui != nil {
		switch mode {
		case 0:
			if a := m.LastAspect(); a > 0.2 && a < 6 {
				ui.FitVideoAspect(a)
			}
		case 1:
			ui.FitVideoAspect(16.0 / 9.0)
		case 4:
			ui.FitVideoAspect(16.0 / 10.0)
		case 3:
			ui.FitVideoAspect(4.0 / 3.0)
		}
	}
}

func (m *MpvHost) applyBrightness(v float64) {
	c := m.current()
	if c == nil {
		return
	}
	if v == 0 {
		v = 100
	}
	v = math.Max(10, math.Min(100, v))
	b := int(math.Round((v - 100) / 2))
	_ = c.SetProperty("brightness", b)
}

func (m *MpvHost) applyVolume(v float64) {
	c := m.current()
	if c == nil {
		return
	}
	_ = c.SetProperty("volume", math.Max(0, math.Min(130, v)))
}

// ───────────────────────────── 事件 / 属性 ─────────────────────────────

func shortCodec(name string) string {
	s := strings.ToLower(strings.TrimSpace(name))
	switch s {
	case "":
		return ""
	case "h264", "avc", "avc1":
		return "H264"
	case "hevc", "h265", "hev1", "hvc1":
		return "HEVC"
	case "vp9", "vp09":
		return "VP9"
	case "av1", "av01":
		return "AV1"
	case "mpeg2video":
		return "MPEG2"
	case "aac":
		return "AAC"
	case "ac3":
		return "AC3"
	case "eac3":
		return "EAC3"
	case "truehd":
		return "TRUEHD"
	case "dts":
		return "DTS"
	case "mp3":
		return "MP3"
	case "opus":
		return "OPUS"
	case "flac":
		return "FLAC"
	}
	return strings.ToUpper(s)
}

func buildMediaInfo(list []any) string {
	var v, a map[string]any
	for _, it := range list {
		t, _ := it.(map[string]any)
		if t == nil {
			continue
		}
		if t["type"] == "video" && t["selected"] == true && v == nil {
			v = t
		}
		if t["type"] == "audio" && t["selected"] == true && a == nil {
			a = t
		}
	}
	if v == nil {
		for _, it := range list {
			t, _ := it.(map[string]any)
			if t != nil && t["type"] == "video" && t["albumart"] != true {
				v = t
				break
			}
		}
	}
	if a == nil {
		for _, it := range list {
			t, _ := it.(map[string]any)
			if t != nil && t["type"] == "audio" {
				a = t
				break
			}
		}
	}
	var parts []string
	if v != nil {
		h := jsonInt(v["demux-h"])
		if h == 0 {
			h = jsonInt(v["source-h"])
		}
		if h > 0 {
			parts = append(parts, fmt.Sprintf("%dP", h))
		}
		if vc := shortCodec(jsonStr(v["codec"])); vc != "" {
			parts = append(parts, vc)
		}
	}
	if a != nil {
		if ac := shortCodec(jsonStr(a["codec"])); ac != "" {
			parts = append(parts, ac)
		}
	}
	if len(parts) == 0 {
		return "mpv"
	}
	return strings.Join(parts, " | ")
}

func applyTrackList(list []any) (mpvTracks, string) {
	audio := []mpvTrack{}
	sub := []mpvTrack{}
	ai, si := 0, 0
	for _, it := range list {
		t, _ := it.(map[string]any)
		if t == nil {
			continue
		}
		if t["type"] == "audio" {
			label := jsonStr(t["title"])
			if label == "" {
				label = jsonStr(t["lang"])
			}
			if label == "" {
				label = fmt.Sprintf("音轨 %d", ai+1)
			}
			audio = append(audio, mpvTrack{Index: ai, ID: t["id"], Label: label, Lang: jsonStr(t["lang"]), Codec: jsonStr(t["codec"]), Active: t["selected"] == true})
			ai++
		} else if t["type"] == "sub" {
			label := jsonStr(t["title"])
			if label == "" {
				label = jsonStr(t["lang"])
			}
			if label == "" {
				label = fmt.Sprintf("字幕 %d", si+1)
			}
			sub = append(sub, mpvTrack{Index: si, ID: t["id"], Label: label, Lang: jsonStr(t["lang"]), Codec: jsonStr(t["codec"]), Active: t["selected"] == true})
			si++
		}
	}
	return mpvTracks{Audio: audio, Sub: sub}, buildMediaInfo(list)
}

func (m *MpvHost) emitLoaded() {
	m.mediaMu.Lock()
	ev := map[string]any{"type": "loaded", "duration": m.media.Duration, "tracks": m.media.Tracks, "info": m.media.Info}
	m.mediaMu.Unlock()
	emit("player:event", ev)
}

func (m *MpvHost) fetchLoadedInfo(c *MpvCtrl) {
	durCh := make(chan any, 1)
	tlCh := make(chan any, 1)
	go func() { v, _ := c.GetProperty("duration"); durCh <- v }()
	go func() { v, _ := c.GetProperty("track-list"); tlCh <- v }()
	dur := <-durCh
	tl := <-tlCh
	if c != m.current() {
		return
	}
	m.mediaMu.Lock()
	if f, ok := dur.(float64); ok {
		m.media.Duration = f
	}
	if list, ok := tl.([]any); ok {
		tr, info := applyTrackList(list)
		m.media.Tracks = tr
		m.media.Info = info
	}
	m.mediaMu.Unlock()
	m.emitLoaded()
}

func (m *MpvHost) pickErrorLog() string {
	m.mu.Lock()
	logs := append([]string(nil), m.logs...)
	m.mu.Unlock()
	re := regexpErr
	for i := len(logs) - 1; i >= 0; i-- {
		l := logs[i]
		// yt-dlp 钩子/无关的普通日志不当作失败原因
		if strings.Contains(l, "ytdl_hook") || strings.Contains(l, "yt-dlp") || strings.Contains(l, "youtube-dl") || strings.Contains(l, "[ytdl]") {
			continue
		}
		if re.MatchString(l) {
			if len(l) > 160 {
				l = l[:160]
			}
			return l
		}
	}
	return ""
}

func (m *MpvHost) onEvent(c *MpvCtrl, ev map[string]any) {
	if c != m.current() {
		return
	}
	name, _ := ev["event"].(string)
	if mpvPostEvent != nil && (name == "start-file" || name == "playback-restart") {
		mpvPostEvent(name)
	}
	switch name {
	case "start-file":
		m.mediaMu.Lock()
		m.media.Loaded = false
		m.media.Started = false
		m.media.Paused = false
		m.media.Tracks = mpvTracks{Audio: []mpvTrack{}, Sub: []mpvTrack{}}
		m.mediaMu.Unlock()
		emit("player:event", map[string]any{"type": "start"})
	case "file-loaded":
		m.mediaMu.Lock()
		m.media.Loaded = true
		m.media.Connecting = false
		m.mediaMu.Unlock()
		go m.fetchLoadedInfo(c)
	case "playback-restart":
		m.mediaMu.Lock()
		started := m.media.Started
		if !started {
			m.media.Started = true
		}
		m.mediaMu.Unlock()
		if !started {
			emit("player:event", map[string]any{"type": "playing"})
		}
		emit("player:event", map[string]any{"type": "buffering", "on": false})
	case "end-file":
		m.handleEndFile(jsonStr(ev["reason"]))
	case "log-message":
		text := strings.TrimSpace(jsonStr(ev["text"]))
		if text != "" {
			m.pushLog(text)
			lvl := strings.ToLower(jsonStr(ev["level"]))
			m.mediaMu.Lock()
			conn := m.media.Connecting
			if conn && (lvl == "error" || lvl == "fatal") {
				m.media.lastErrorDetail = text
			}
			m.mediaMu.Unlock()
		}
	}
}

func (m *MpvHost) handleEndFile(reason string) {
	switch reason {
	case "eof":
		m.mediaMu.Lock()
		m.media.Started = false
		m.media.Loaded = false
		m.mediaMu.Unlock()
		emit("player:event", map[string]any{"type": "ended"})
	case "error", "unknown":
		m.mediaMu.Lock()
		m.media.Started = false
		m.media.Loaded = false
		detail := m.media.lastErrorDetail
		m.mediaMu.Unlock()
		if detail == "" {
			detail = m.pickErrorLog()
		}
		if detail == "" {
			detail = "播放失败"
		}
		// 非直连流预检发现服务端返回的是 JSON / 错误提示：把服务端给出的原因作为失败信息交给界面
		var probeMsg string
		if pr := m.getProbe(); pr != nil {
			switch {
			case pr.Message != "":
				probeMsg = pr.Message
			case pr.Err != "":
				probeMsg = "无法连接服务器"
			case pr.Status >= 400:
				probeMsg = fmt.Sprintf("服务器返回 HTTP %d", pr.Status)
			}
			if probeMsg != "" {
				m.h.logLine("WARN", "MPV", fmt.Sprintf("probe detail: status=%d ct=%q message=%q body=%q", pr.Status, pr.CT, pr.Message, pr.Body))
				detail = probeMsg
			}
		}
		m.h.logLine("WARN", "MPV", fmt.Sprintf("playback failed: reason=%s detail=%q url=%s", reason, detail, m.lastPlayURL()))
		// 出错时把 mpv.log 末尾摘录进 shell.log，方便定位（ffmpeg / hls 的具体报错都在里面）
		dumpTail(mpvLogPath(), 6000, func(line string) { m.h.logLine("WARN", "mpv-diag", line) })
		emit("player:event", map[string]any{"type": "error", "detail": detail})
	}
}

func (m *MpvHost) lastPlayURL() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.lastPlay == nil {
		return ""
	}
	return jsonStr(m.lastPlay["url"])
}

func (m *MpvHost) onProp(c *MpvCtrl, name string, data any) {
	if c != m.current() {
		return
	}
	switch name {
	case "time-pos":
		if _, ok := data.(float64); !ok {
			return
		}
		m.mediaMu.Lock()
		m.media.TimePos = data.(float64)
		now := time.Now()
		send := now.Sub(m.media.lastTimeSent) >= 200*time.Millisecond
		if send {
			m.media.lastTimeSent = now
		}
		dur := m.media.Duration
		pos := m.media.TimePos
		m.mediaMu.Unlock()
		if send {
			emit("player:event", map[string]any{"type": "time", "pos": pos, "duration": dur})
		}
	case "duration":
		if f, ok := data.(float64); ok {
			m.mediaMu.Lock()
			m.media.Duration = f
			m.mediaMu.Unlock()
		}
	case "pause":
		p := data == true
		m.mediaMu.Lock()
		m.media.Paused = p
		m.mediaMu.Unlock()
		emit("player:event", map[string]any{"type": "pause", "paused": p})
	case "track-list":
		if list, ok := data.([]any); ok {
			tr, info := applyTrackList(list)
			m.mediaMu.Lock()
			m.media.Tracks = tr
			m.media.Info = info
			m.mediaMu.Unlock()
			m.emitLoaded()
		}
	case "paused-for-cache":
		emit("player:event", map[string]any{"type": "buffering", "on": data == true})
	case "video-params/aspect":
		if f, ok := data.(float64); ok && f > 0.2 && f < 6 {
			m.lastAspect.Store(math.Float64bits(f))
			// 自动（原始比例 / 无覆盖）模式下，按视频真实宽高比调整窗口，避免左右或上下黑边
			if mode := m.h.cfgSnapshot().Prefs.ScaleMode; mode == 0 && ui != nil {
				ui.FitVideoAspect(f)
			}
		}
	}
}

func (m *MpvHost) onExit(c *MpvCtrl, code int, detail string) {
	m.mu.Lock()
	if c == nil || m.ctrl != c {
		m.mu.Unlock()
		return
	}
	quitting := m.appQuitting
	m.ctrl = nil
	m.runningOpts = nil
	m.ready = false
	m.mu.Unlock()
	m.h.logLine("WARN", "MPV", fmt.Sprintf("mpv exited unexpectedly: code=%d %s", code, detail))
	if !quitting {
		m.mediaMu.Lock()
		m.media.Started = false
		m.mediaMu.Unlock()
		emit("player:event", map[string]any{"type": "error", "detail": "播放器意外退出"})
	}
}

// Shutdown 应用退出时优雅关闭 mpv。
func (m *MpvHost) Shutdown() {
	m.mu.Lock()
	m.appQuitting = true
	c := m.ctrl
	m.ctrl = nil
	m.mu.Unlock()
	if c != nil {
		pid := c.Pid
		c.Quit()
		deadline := time.Now().Add(1500 * time.Millisecond)
		for pid > 0 && time.Now().Before(deadline) && processAlive(pid) {
			time.Sleep(60 * time.Millisecond)
		}
		if pid > 0 && processAlive(pid) {
			_ = killProcess(pid)
		}
	}
}

var regexpErr = regexp.MustCompile(`(?i)error|failed|unable|invalid|refused|timed out`)
