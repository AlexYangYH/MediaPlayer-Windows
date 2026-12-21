//go:build linux

package main

import (
	"math"
	"os"
	"testing"
	"time"
)

// TestVideoAspectObserved 验证 mpv 的 video-params/aspect 属性会被观察到（用于按视频比例自动调整窗口宽度、消除黑边）。
// /tmp/mpvtest 的素材是 320x240（4:3），期望上报约 1.3333。
func TestVideoAspectObserved(t *testing.T) {
	if _, err := os.Stat("/tmp/mpvtest/index.m3u8"); err != nil {
		t.Skip("no /tmp/mpvtest assets")
	}
	os.Setenv("MP_CONFIG_DIR", t.TempDir())
	os.Setenv("MPV_PATH", testMpvPath())
	os.Setenv("MPV_EXTRA_ARGS", "--vo=null --ao=null")
	os.Setenv("MPV_AO", "")
	var fitted []float64
	prevUI := ui
	ui = &fitCaptureUI{onFit: func(a float64) { fitted = append(fitted, a) }}
	defer func() { ui = prevUI }()

	h := newHost()
	h.mpv.setWinHandle("")
	res := h.mpv.StartPlayback(map[string]any{"url": "/tmp/mpvtest/index.m3u8", "isDirect": true, "hwdecMode": 2})
	if ok, _ := res["ok"].(bool); !ok {
		t.Fatalf("StartPlayback failed: %v", res)
	}
	defer h.mpv.Shutdown()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if a := h.mpv.LastAspect(); a > 0 {
			if math.Abs(a-4.0/3.0) > 0.05 {
				t.Fatalf("aspect=%v, want ~1.3333", a)
			}
			time.Sleep(300 * time.Millisecond)
			if len(fitted) == 0 {
				t.Fatalf("FitVideoAspect was not called")
			}
			t.Logf("aspect=%v fit calls=%v", a, fitted)
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	dumpTail(mpvLogPath(), 4000, func(l string) { t.Log("mpv: " + l) })
	t.Fatalf("video-params/aspect was not reported within 10s")
}
