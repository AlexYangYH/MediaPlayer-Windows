//go:build linux

package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// TestCatchupAuthorizationHeader 端到端验证：StartPlayback 对非直连（回看）请求
// 通过 options/http-header-fields 把 Authorization: Bearer <token> 传给 mpv，
// mpv 带着该头请求 catchup 地址（本地模拟服务器要求 Bearer，否则 401），并能正常起播。
func TestCatchupAuthorizationHeader(t *testing.T) {
	assets := "/tmp/mpvtest"
	if _, err := os.Stat(filepath.Join(assets, "index.m3u8")); err != nil {
		t.Skip("no /tmp/mpvtest assets")
	}
	os.Setenv("MP_CONFIG_DIR", t.TempDir())
	os.Setenv("MPV_PATH", testMpvPath())
	os.Setenv("MPV_EXTRA_ARGS", "--vo=null --ao=null --ytdl=no")

	const tok = "tok-123456"
	var gotAuth atomic.Value
	var unauthorized atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/api/v1/stream/catchup/") {
			http.NotFound(w, r)
			return
		}
		a := r.Header.Get("Authorization")
		if a != "" {
			gotAuth.Store(a)
		}
		if a != "Bearer "+tok {
			unauthorized.Add(1)
			w.WriteHeader(401)
			w.Write([]byte("need auth"))
			return
		}
		// catchup 端点返回 index.m3u8（列表内的相对路径 index0.ts 会被解析到 /api/v1/stream/catchup/index0.ts）
		base := filepath.Base(r.URL.Path)
		if base == "1" {
			base = "index.m3u8"
		}
		http.ServeFile(w, r, filepath.Join(assets, base))
	}))
	defer srv.Close()

	h := newHost()
	h.applyConfig([]byte(fmt.Sprintf(`{"serverUrl":%q,"accessToken":%q}`, srv.URL, tok)))
	h.mpv.setWinHandle("")

	// 监听 mpv 事件（emit 依赖 ui==nil 会丢弃，这里直接轮询 State）
	res := h.mpv.StartPlayback(map[string]any{
		"url":       srv.URL + "/api/v1/stream/catchup/1?start=1700000000&end=1700003600",
		"isDirect":  false,
		"userAgent": DefaultUA,
		"hwdecMode": 2,
		"voPref":    0,
	})
	if ok, _ := res["ok"].(bool); !ok {
		t.Fatalf("StartPlayback failed: %v", res)
	}
	defer h.mpv.Shutdown()

	deadline := time.Now().Add(10 * time.Second)
	loaded := false
	for time.Now().Before(deadline) {
		st := h.mpv.State()
		if b, _ := st["loaded"].(bool); b {
			loaded = true
			break
		}
		time.Sleep(150 * time.Millisecond)
	}
	t.Logf("State=%v gotAuth=%v unauthorized=%d", h.mpv.State(), gotAuth.Load(), unauthorized.Load())
	if unauthorized.Load() > 0 {
		t.Fatalf("mpv requested catchup without Authorization header (401 x%d)", unauthorized.Load())
	}
	if gotAuth.Load() != "Bearer "+tok {
		t.Fatalf("Authorization header not received by server: %v", gotAuth.Load())
	}
	if !loaded {
		dumpTail(mpvLogPath(), 4000, func(l string) { t.Log("mpv: " + l) })
		t.Fatalf("mpv did not load catchup stream within 10s")
	}
}

// TestCatchupTokenInUserAgent 端到端验证：对非直连（回看/代理）请求，token 还会以 “(Token=xxx)” 形式
// 写进 User-Agent（与安卓 VLC 内核一致）。模拟服务器只认 UA 里的 token（不看 Authorization 头），
// 播放列表和 HLS 切片的请求都必须带上它，否则 401。
func TestCatchupTokenInUserAgent(t *testing.T) {
	assets := "/tmp/mpvtest"
	if _, err := os.Stat(filepath.Join(assets, "index.m3u8")); err != nil {
		t.Skip("no /tmp/mpvtest assets")
	}
	os.Setenv("MP_CONFIG_DIR", t.TempDir())
	os.Setenv("MPV_PATH", testMpvPath())
	os.Setenv("MPV_EXTRA_ARGS", "--vo=null --ao=null --ytdl=no")

	const tok = "tok-abcdef"
	var unauthorized atomic.Int32
	var tsRequests atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/api/v1/stream/catchup/") {
			http.NotFound(w, r)
			return
		}
		if !strings.Contains(r.Header.Get("User-Agent"), "(Token="+tok+")") {
			unauthorized.Add(1)
			w.WriteHeader(401)
			w.Write([]byte("need auth"))
			return
		}
		base := filepath.Base(r.URL.Path)
		if base == "1" {
			base = "index.m3u8"
		}
		if strings.HasSuffix(base, ".ts") {
			tsRequests.Add(1)
		}
		http.ServeFile(w, r, filepath.Join(assets, base))
	}))
	defer srv.Close()

	h := newHost()
	h.applyConfig([]byte(fmt.Sprintf(`{"serverUrl":%q,"accessToken":%q}`, srv.URL, tok)))
	h.mpv.setWinHandle("")
	res := h.mpv.StartPlayback(map[string]any{
		"url":       srv.URL + "/api/v1/stream/catchup/1?start=1700000000&end=1700003600",
		"isDirect":  false,
		"userAgent": "",
		"hwdecMode": 2,
		"voPref":    0,
	})
	if ok, _ := res["ok"].(bool); !ok {
		t.Fatalf("StartPlayback failed: %v", res)
	}
	defer h.mpv.Shutdown()

	deadline := time.Now().Add(12 * time.Second)
	for time.Now().Before(deadline) && tsRequests.Load() == 0 {
		time.Sleep(150 * time.Millisecond)
	}
	if unauthorized.Load() > 0 {
		t.Fatalf("mpv requested catchup/segment without (Token=...) user-agent (401 x%d)", unauthorized.Load())
	}
	if tsRequests.Load() == 0 {
		t.Fatalf("mpv did not fetch any HLS segment with token in user-agent")
	}
	// 直连地址绝不能带 token
	h2 := newHost()
	h2.applyConfig([]byte(fmt.Sprintf(`{"serverUrl":%q,"accessToken":%q}`, "http://127.0.0.1:1", tok)))
	direct := playbackUserAgent("", true, h2.cfgSnapshot().AccessToken)
	if strings.Contains(direct, "(Token=") {
		t.Fatalf("direct url user-agent leaked token: %s", direct)
	}
}

// testMpvPath 选择本机可用的 mpv：优先环境变量 MPV_PATH，其次系统 /usr/bin/mpv，最后是本地解包的 mpv 0.42 AppImage。
func testMpvPath() string {
	if p := os.Getenv("MPV_PATH"); p != "" {
		return p
	}
	for _, c := range []string{"/usr/bin/mpv", "/tmp/squashfs-root/AppRun"} {
		if _, err := os.Stat(c); err == nil {
			return c
		}
	}
	return "/usr/bin/mpv"
}

// captureUI 记录 Go 侧通过 Eval 发给页面的 JS（用于断言事件内容）。
type captureUI struct {
	stubUI
	mu    sync.Mutex
	evals []string
}

func (c *captureUI) Eval(js string) {
	c.mu.Lock()
	c.evals = append(c.evals, js)
	c.mu.Unlock()
}

func (c *captureUI) waitFor(t *testing.T, substr string, d time.Duration) string {
	t.Helper()
	deadline := time.Now().Add(d)
	for time.Now().Before(deadline) {
		c.mu.Lock()
		for _, js := range c.evals {
			if strings.Contains(js, substr) {
				c.mu.Unlock()
				return js
			}
		}
		c.mu.Unlock()
		time.Sleep(100 * time.Millisecond)
	}
	return ""
}

// TestCatchupJSONErrorReported 复现 r8 真机现象：回看接口返回 HTTP 200 + application/json（业务错误）。
// 期望：Go 侧预检把 status/Content-Type/body 写日志，mpv 起不了播时把服务端的 message 作为 error.detail 发给页面。
func TestCatchupJSONErrorReported(t *testing.T) {
	assets := "/tmp/mpvtest"
	if _, err := os.Stat(filepath.Join(assets, "index.m3u8")); err != nil {
		t.Skip("no /tmp/mpvtest assets")
	}
	os.Setenv("MP_CONFIG_DIR", t.TempDir())
	os.Setenv("MPV_PATH", testMpvPath())
	os.Setenv("MPV_EXTRA_ARGS", "--vo=null --ao=null")

	capUI := &captureUI{}
	prevUI := ui
	ui = capUI
	defer func() { ui = prevUI }()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(200)
		w.Write([]byte(`{"code":500,"message":"该频道暂不支持回看"}`))
	}))
	defer srv.Close()

	h := newHost()
	h.applyConfig([]byte(fmt.Sprintf(`{"serverUrl":%q,"accessToken":"tok-1"}`, srv.URL)))
	h.mpv.setWinHandle("")
	res := h.mpv.StartPlayback(map[string]any{
		"url":       srv.URL + "/api/v1/stream/catchup/7?start=1700000000&end=1700003600",
		"isDirect":  false,
		"userAgent": DefaultUA,
		"hwdecMode": 2,
	})
	if ok, _ := res["ok"].(bool); !ok {
		t.Fatalf("StartPlayback failed: %v", res)
	}
	defer h.mpv.Shutdown()

	ev := capUI.waitFor(t, "该频道暂不支持回看", 8*time.Second)
	if ev == "" {
		t.Fatalf("no player:event error with server message emitted, evals=%v", capUI.evals)
	}
	// 必须是 error 事件（JS 字符串里引号被转义，检查 \"type\":\"error\"）
	if !strings.Contains(ev, `type\":\"error`) || !strings.Contains(ev, `player:event`) {
		t.Fatalf("expected player:event error, got: %s", ev)
	}
	pr := h.mpv.getProbe()
	if pr == nil || pr.Status != 200 || !strings.Contains(pr.CT, "application/json") || pr.Message != "该频道暂不支持回看" {
		t.Fatalf("probe result unexpected: %+v", pr)
	}
}

// TestCatchupJSONPlayURL 服务端在 JSON 里给出真实播放地址时，客户端应改用它播放并成功起播。
func TestCatchupJSONPlayURL(t *testing.T) {
	assets := "/tmp/mpvtest"
	if _, err := os.Stat(filepath.Join(assets, "index.m3u8")); err != nil {
		t.Skip("no /tmp/mpvtest assets")
	}
	os.Setenv("MP_CONFIG_DIR", t.TempDir())
	os.Setenv("MPV_PATH", testMpvPath())
	os.Setenv("MPV_EXTRA_ARGS", "--vo=null --ao=null")

	var srvURL string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasPrefix(r.URL.Path, "/api/v1/stream/catchup/"):
			w.Header().Set("Content-Type", "application/json")
			w.Write([]byte(fmt.Sprintf(`{"code":0,"data":{"url":%q}}`, srvURL+"/real/index.m3u8")))
		case strings.HasPrefix(r.URL.Path, "/real/"):
			http.ServeFile(w, r, filepath.Join(assets, filepath.Base(r.URL.Path)))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	srvURL = srv.URL

	h := newHost()
	h.applyConfig([]byte(fmt.Sprintf(`{"serverUrl":%q,"accessToken":"tok-1"}`, srv.URL)))
	h.mpv.setWinHandle("")
	res := h.mpv.StartPlayback(map[string]any{
		"url":       srv.URL + "/api/v1/stream/catchup/7?start=1700000000&end=1700003600",
		"isDirect":  false,
		"userAgent": DefaultUA,
		"hwdecMode": 2,
	})
	if ok, _ := res["ok"].(bool); !ok {
		t.Fatalf("StartPlayback failed: %v", res)
	}
	defer h.mpv.Shutdown()

	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if b, _ := h.mpv.State()["loaded"].(bool); b {
			return
		}
		time.Sleep(150 * time.Millisecond)
	}
	dumpTail(mpvLogPath(), 4000, func(l string) { t.Log("mpv: " + l) })
	t.Fatalf("mpv did not load JSON-provided play url within 10s, probe=%+v", h.mpv.getProbe())
}

// TestProbeJSONHelpers 纯函数测试：jsonMessage / jsonPlayURL / clipRunes。
func TestProbeJSONHelpers(t *testing.T) {
	var v any
	_ = json.Unmarshal([]byte(`{"code":502,"msg":"回看流代理失败"}`), &v)
	if got := jsonMessage(v); got != "回看流代理失败" {
		t.Fatalf("jsonMessage=%q", got)
	}
	_ = json.Unmarshal([]byte(`{"code":0,"data":"http://a.b/c.m3u8"}`), &v)
	if got := jsonPlayURL(v); got != "http://a.b/c.m3u8" {
		t.Fatalf("jsonPlayURL(data string)=%q", got)
	}
	_ = json.Unmarshal([]byte(`{"data":{"play_url":"https://x.y/z.m3u8","title":"t"}}`), &v)
	if got := jsonPlayURL(v); got != "https://x.y/z.m3u8" {
		t.Fatalf("jsonPlayURL(play_url)=%q", got)
	}
	v = nil
	_ = json.Unmarshal([]byte(`#EXTM3U\n#EXT-X-VERSION:3`), &v)
	if got := jsonPlayURL(v); got != "" {
		t.Fatalf("jsonPlayURL(plain)=%q", got)
	}
	if clipRunes("一二三四五", 3) != "一二三…" {
		t.Fatalf("clipRunes failed: %q", clipRunes("一二三四五", 3))
	}
}
