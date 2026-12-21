package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// MpvCtrl 启动 mpv 并通过它的 JSON IPC（Windows 命名管道 / Unix socket）发送指令、订阅属性与事件。
// 协议参考：https://mpv.io/manual/master/#json-ipc
type MpvCtrl struct {
	bin     string
	args    []string
	ipcPath string

	mu          sync.Mutex
	cmd         *exec.Cmd
	conn        io.ReadWriteCloser
	w           *bufio.Writer
	reqID       int
	pending     map[int]chan mpvResult
	obsSeq      int
	obsByName   map[string]int
	obsNameByID map[int]string
	Pid         int
	connected   bool
	closed      bool
	exitEmitted bool
	done        atomic.Bool
	firstReply  atomic.Bool  // 是否收到过 mpv 的任何 IPC 回复/事件（用于诊断 mpv 是否响应）
	lastStderr  atomic.Value // string：最近一行 mpv stderr，出错时拼进错误信息

	OnEvent  func(ev map[string]any)
	OnProp   func(name string, data any)
	OnExit   func(code int, detail string)
	OnStderr func(line string)
	OnLog    func(level, msg string)
}

type mpvResult struct {
	data any
	err  error
}

func NewMpvCtrl(bin string, args []string, ipcPath string) *MpvCtrl {
	return &MpvCtrl{
		bin: bin, args: args, ipcPath: ipcPath,
		pending:     map[int]chan mpvResult{},
		obsSeq:      100,
		obsByName:   map[string]int{},
		obsNameByID: map[int]string{},
	}
}

func (c *MpvCtrl) logf(format string, a ...any) { log.Printf("[mpv] "+format, a...) }

func (c *MpvCtrl) logLine(level, msg string) {
	if c.OnLog != nil {
		c.OnLog(level, msg)
	}
}

// Start 启动 mpv 进程并连接 IPC；返回时 IPC 已就绪。
func (c *MpvCtrl) Start() error {
	if runtime.GOOS != "windows" {
		_ = os.Remove(c.ipcPath)
	}
	c.mu.Lock()
	c.closed = false
	c.mu.Unlock()
	c.logf("spawn %s %s", c.bin, strings.Join(c.args, " "))
	cmd := exec.Command(c.bin, c.args...)
	prepareCmd(cmd) // Windows: 隐藏 mpv 控制台窗口
	// 用 cmd.Stderr = io.Writer 而不是 StderrPipe：后者在 cmd.Wait 时会提前关闭读端，
	// mpv 快速失败（例如参数错误立即 exit 1）时 stderr 会丢失。Writer 由 exec 的拷贝协程
	// 持续读取，Wait 会等它读完，保证错误行不丢。
	lw := &stderrLineWriter{fn: func(line string) {
		c.lastStderr.Store(line)
		if c.OnStderr != nil {
			c.OnStderr(line)
		}
	}}
	cmd.Stderr = lw
	if err := cmd.Start(); err != nil {
		c.logLine("ERROR", "spawn "+c.bin+" failed: "+err.Error())
		return fmt.Errorf("无法启动 mpv: %v", err)
	}
	c.mu.Lock()
	c.cmd = cmd
	c.Pid = cmd.Process.Pid
	c.mu.Unlock()
	c.logLine("INFO", fmt.Sprintf("spawned pid=%d bin=%s args=%s", cmd.Process.Pid, c.bin, strings.Join(c.args, " ")))

	go func() {
		err := cmd.Wait()
		c.done.Store(true)
		code := 0
		detail := ""
		if err != nil {
			code = -1
			detail = err.Error()
			if ee, ok := err.(*exec.ExitError); ok {
				code = ee.ExitCode()
				detail = ""
			}
		}
		c.logf("process exit code=%d %s", code, detail)
		c.logLine("INFO", fmt.Sprintf("process exit pid=%d code=%d %s", c.Pid, code, detail))
		c.mu.Lock()
		suppressed := c.exitEmitted
		c.mu.Unlock()
		if !suppressed && c.OnExit != nil {
			c.OnExit(code, detail)
		}
	}()

	conn, err := c.connectWithRetry(cmd)
	if err != nil {
		return err
	}
	c.mu.Lock()
	c.conn = conn
	c.w = bufio.NewWriter(conn)
	c.connected = true
	c.mu.Unlock()
	go c.readLoop(conn)
	c.logLine("INFO", "ipc connected "+c.ipcPath)
	return nil
}

func (c *MpvCtrl) exited() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.closed || c.done.Load()
}

// exitError 在 mpv 已退出/被销毁导致连不上 IPC 时，带上最近一行 stderr，便于日志直接看出原因。
func (c *MpvCtrl) exitError() error {
	if s, _ := c.lastStderr.Load().(string); s != "" {
		return errors.New("mpv closed: " + s)
	}
	return errors.New("mpv closed")
}

// stderrLineWriter 把 mpv 的 stderr 字节流按行拆开回调（也处理 \r\n）。
type stderrLineWriter struct {
	mu  sync.Mutex
	buf []byte
	fn  func(string)
}

func (w *stderrLineWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.buf = append(w.buf, p...)
	for {
		i := bytes.IndexByte(w.buf, '\n')
		if i < 0 {
			break
		}
		line := strings.TrimSpace(string(w.buf[:i]))
		w.buf = w.buf[i+1:]
		if line != "" && w.fn != nil {
			w.fn(line)
		}
	}
	if len(w.buf) > 1<<20 {
		w.buf = w.buf[:0]
	}
	return len(p), nil
}

func (c *MpvCtrl) connectWithRetry(cmd *exec.Cmd) (io.ReadWriteCloser, error) {
	start := time.Now()
	const timeout = 6000 * time.Millisecond
	for {
		if c.exited() {
			return nil, c.exitError()
		}
		if c.done.Load() {
			return nil, errors.New("mpv exited early")
		}
		conn, err := dialNamedPipe(c.ipcPath) // Windows: 重叠 I/O 命名管道；其它系统: unix socket
		if err == nil {
			return conn, nil
		}
		if time.Since(start) > timeout {
			return nil, errors.New("mpv IPC 连接超时")
		}
		time.Sleep(40 * time.Millisecond)
	}
}

func (c *MpvCtrl) readLoop(conn io.ReadWriteCloser) {
	rd := bufio.NewReaderSize(conn, 256*1024)
	for {
		line, err := rd.ReadString('\n')
		if len(line) > 0 {
			c.handleLine(strings.TrimSpace(line))
		}
		if err != nil {
			c.mu.Lock()
			c.connected = false
			c.mu.Unlock()
			c.logLine("INFO", "ipc read loop exit: "+err.Error())
			return
		}
	}
}

func toInt(v any) (int, bool) {
	switch n := v.(type) {
	case float64:
		return int(n), true
	case int:
		return n, true
	case int64:
		return int(n), true
	}
	return 0, false
}

func (c *MpvCtrl) handleLine(line string) {
	if line == "" {
		return
	}
	var msg map[string]any
	if err := json.Unmarshal([]byte(line), &msg); err != nil {
		return
	}
	c.firstReply.Store(true)
	if rid, ok := toInt(msg["request_id"]); ok {
		_, hasErr := msg["error"]
		_, hasData := msg["data"]
		if hasErr || hasData {
			c.mu.Lock()
			ch := c.pending[rid]
			delete(c.pending, rid)
			c.mu.Unlock()
			if ch != nil {
				if es, _ := msg["error"].(string); es != "" && es != "success" {
					ch <- mpvResult{err: errors.New(es)}
				} else {
					ch <- mpvResult{data: msg["data"]}
				}
			}
			return
		}
	}
	if ev, _ := msg["event"].(string); ev == "property-change" {
		name, _ := msg["name"].(string)
		if name == "" {
			if id, ok := toInt(msg["id"]); ok {
				c.mu.Lock()
				name = c.obsNameByID[id]
				c.mu.Unlock()
			}
		}
		if name != "" && c.OnProp != nil {
			c.OnProp(name, msg["data"])
		}
		return
	}
	if c.OnEvent != nil {
		c.OnEvent(msg)
	}
}

func (c *MpvCtrl) emitExit(code int, detail string) {
	c.mu.Lock()
	if c.exitEmitted {
		c.mu.Unlock()
		return
	}
	c.exitEmitted = true
	c.connected = false
	for id, ch := range c.pending {
		ch <- mpvResult{err: errors.New("mpv exited")}
		delete(c.pending, id)
	}
	c.mu.Unlock()
	if c.OnExit != nil {
		c.OnExit(code, detail)
	}
}

// Send 发送一条 mpv 指令并等待结果（带超时）。
func (c *MpvCtrl) Send(command []any, timeout time.Duration) (any, error) {
	c.mu.Lock()
	if c.closed || !c.connected || c.conn == nil || c.w == nil {
		c.mu.Unlock()
		return nil, errors.New("mpv not connected")
	}
	c.reqID++
	id := c.reqID
	ch := make(chan mpvResult, 1)
	c.pending[id] = ch
	b, _ := json.Marshal(map[string]any{"command": command, "request_id": id})
	_, werr := c.w.Write(append(b, '\n'))
	if werr == nil {
		werr = c.w.Flush()
	}
	if werr != nil {
		delete(c.pending, id)
		c.mu.Unlock()
		return nil, werr
	}
	c.mu.Unlock()
	select {
	case r := <-ch:
		return r.data, r.err
	case <-time.After(timeout):
		c.mu.Lock()
		delete(c.pending, id)
		c.mu.Unlock()
		cmdDesc := ""
		if jb, jerr := json.Marshal(command); jerr == nil {
			cmdDesc = string(jb)
			if len(cmdDesc) > 160 {
				cmdDesc = cmdDesc[:160] + "…"
			}
		}
		c.logLine("WARN", fmt.Sprintf("command timeout after %s (no reply from mpv, replied_before=%v): %s", timeout, c.firstReply.Load(), cmdDesc))
		return nil, errors.New("mpv command timeout")
	}
}

// SendAsync 只发送不等待回复（observe_property / request_log_messages 这类无需结果的指令），
// 避免 mpv 无响应时把启动流程拖住。
func (c *MpvCtrl) SendAsync(command []any) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed || !c.connected || c.conn == nil || c.w == nil {
		return errors.New("mpv not connected")
	}
	b, _ := json.Marshal(map[string]any{"command": command})
	_, err := c.w.Write(append(b, '\n'))
	if err == nil {
		err = c.w.Flush()
	}
	return err
}

// Replied 表示 mpv 是否对任何 IPC 指令给过回复/事件。
func (c *MpvCtrl) Replied() bool { return c.firstReply.Load() }

func (c *MpvCtrl) SetProperty(name string, value any) error {
	_, err := c.Send([]any{"set_property", name, value}, 8*time.Second)
	return err
}

func (c *MpvCtrl) GetProperty(name string) (any, error) {
	return c.Send([]any{"get_property", name}, 8*time.Second)
}

func (c *MpvCtrl) Observe(name string) {
	c.mu.Lock()
	if _, ok := c.obsByName[name]; ok {
		c.mu.Unlock()
		return
	}
	c.obsSeq++
	id := c.obsSeq
	c.obsByName[name] = id
	c.obsNameByID[id] = name
	c.mu.Unlock()
	if err := c.SendAsync([]any{"observe_property", id, name}); err != nil {
		c.logLine("WARN", "observe_property "+name+": "+err.Error())
	}
}

// Destroy 主动销毁：先 IPC quit，未退出再强杀；不触发“意外退出”回调。
func (c *MpvCtrl) Destroy() {
	c.mu.Lock()
	c.closed = true
	c.exitEmitted = true
	if c.conn != nil && c.connected {
		_, _ = c.w.WriteString("{\"command\":[\"quit\"]}\n")
		_ = c.w.Flush()
	}
	conn := c.conn
	c.conn = nil
	c.connected = false
	cmd := c.cmd
	c.cmd = nil
	for id, ch := range c.pending {
		ch <- mpvResult{err: errors.New("mpv destroyed")}
		delete(c.pending, id)
	}
	c.mu.Unlock()
	if conn != nil {
		_ = conn.Close()
	}
	if cmd != nil && cmd.Process != nil {
		proc := cmd.Process
		go func() {
			time.Sleep(600 * time.Millisecond)
			_ = proc.Kill()
		}()
	}
}

// Quit 应用退出时使用：尽量优雅退出 mpv，若 1.2 秒内未退出则强制结束进程，避免残留。
func (c *MpvCtrl) Quit() {
	c.mu.Lock()
	c.closed = true
	c.exitEmitted = true
	conn, w, connected := c.conn, c.w, c.connected
	pid := c.Pid
	c.mu.Unlock()
	if conn != nil && connected && w != nil {
		_, _ = w.WriteString("{\"command\":[\"quit\"]}\n")
		_ = w.Flush()
	}
	if pid > 0 {
		go func() {
			deadline := time.Now().Add(1200 * time.Millisecond)
			for time.Now().Before(deadline) {
				if !processAlive(pid) {
					return
				}
				time.Sleep(80 * time.Millisecond)
			}
			_ = killProcess(pid)
		}()
	}
}

func mpvIPCPath() string {
	name := fmt.Sprintf("mediaplayer-mpv-%d-%d", os.Getpid(), time.Now().UnixNano())
	if runtime.GOOS == "windows" {
		return `\\.\pipe\` + name
	}
	return filepath.Join(os.TempDir(), name+".sock")
}
