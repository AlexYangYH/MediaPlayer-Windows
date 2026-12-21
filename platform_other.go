//go:build !windows

package main

// 非 Windows 构建仅用于无界面联调 / 测试：通过 stdin 逐行接收 {"t":"invoke","id":..,"name":..,"args":[..]}，
// stdout 逐行输出 {"t":"reply",...} / {"t":"event",...} / {"t":"eval","js":...}。

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"runtime"
	"syscall"
	"time"
)

type stubUI struct{}

func (stubUI) Eval(js string) {
	b, _ := json.Marshal(map[string]any{"t": "eval", "js": js})
	fmt.Println(string(b))
}
func (stubUI) ToggleFullscreen() bool  { return false }
func (stubUI) IsFullscreen() bool      { return false }
func (stubUI) Minimize()               {}
func (stubUI) Close()                  {}
func (stubUI) EnterPip() bool          { return false }
func (stubUI) ExitPip() bool           { return false }
func (stubUI) SetPipEnabled(bool)      {}
func (stubUI) FitVideoAspect(float64)  {}
func (stubUI) SetTransparent(bool)     {}
func (stubUI) Quit()                   {}
func (stubUI) SetAutoStart(bool) error { return nil }
func (stubUI) OpenExternal(string)     {}
func (stubUI) About(deviceID string) map[string]any {
	hn, _ := os.Hostname()
	return map[string]any{
		"os": runtime.GOOS, "hardware": hn + " · x64", "cpu": "unknown", "ram": "0 GB",
		"ip": getLanIP(), "deviceId": deviceID, "version": AppVersion, "player": "mpv (libmpv)",
		"electron": "—", "shell": "Go (headless)",
	}
}
func (stubUI) SysInfo() map[string]any {
	hn, _ := os.Hostname()
	return map[string]any{"hostname": hn, "osName": runtime.GOOS, "osRelease": "", "platform": runtime.GOOS, "arch": runtime.GOARCH, "version": AppVersion, "deviceModel": hn}
}

func run() {
	runtime.LockOSThread()
	h := newHost()
	globalHost = h
	h.applyConfig(loadConfigRaw())
	ui = stubUI{}
	startConfigServer(h)

	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGINT, syscall.SIGTERM)
	go func() {
		<-sig
		h.mpv.Shutdown()
		time.Sleep(200 * time.Millisecond)
		os.Exit(0)
	}()

	sc := bufio.NewScanner(os.Stdin)
	sc.Buffer(make([]byte, 1024*1024), 16*1024*1024)
	for sc.Scan() {
		line := sc.Bytes()
		var m struct {
			T      string            `json:"t"`
			ID     any               `json:"id"`
			Name   string            `json:"name"`
			Args   []json.RawMessage `json:"args"`
			OK     bool              `json:"ok"`
			Result json.RawMessage   `json:"result"`
			Error  string            `json:"error"`
		}
		if err := json.Unmarshal(line, &m); err != nil {
			continue
		}
		switch m.T {
		case "invoke":
			res, err := h.Invoke(m.Name, m.Args)
			out := map[string]any{"t": "reply", "id": m.ID, "ok": err == nil}
			if err != nil {
				out["error"] = err.Error()
			} else {
				out["result"] = res
			}
			b, _ := json.Marshal(out)
			fmt.Println(string(b))
		case "callReply":
			h.HandleMessage(string(line))
		case "quit":
			h.mpv.Shutdown()
			time.Sleep(200 * time.Millisecond)
			return
		}
	}
}

func prepareCmd(cmd *exec.Cmd) {}

func processAlive(pid int) bool {
	return syscall.Kill(pid, 0) == nil
}

func killProcess(pid int) error {
	return syscall.Kill(pid, syscall.SIGKILL)
}
