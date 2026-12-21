//go:build windows

package main

import (
	"errors"
	"io"
	"sync"
	"sync/atomic"

	"golang.org/x/sys/windows"
)

// overlappedPipe 是 mpv JSON IPC 在 Windows 命名管道上的客户端实现。
//
// 为什么不用 os.OpenFile：os.OpenFile 打开的是“同步句柄”，同一个句柄上一个线程
// 阻塞在 ReadFile 等回复时，另一个线程的 WriteFile 可能被同步 I/O 串行化卡住，
// 或者读端迟迟收不到服务端异步写入的回复（mpv 服务端是 FILE_FLAG_OVERLAPPED 管道）。
// 这里直接用 FILE_FLAG_OVERLAPPED 打开句柄，读写各自用独立的 OVERLAPPED + 事件，
// 行为与 mpv 服务端以及 Linux/macOS 的 socket 版本一致：写入立即返回，读线程阻塞等数据。
type overlappedPipe struct {
	h    windows.Handle
	evR  windows.Handle
	evW  windows.Handle
	rMu  sync.Mutex
	wMu  sync.Mutex
	dead atomic.Bool
}

func dialNamedPipe(path string) (io.ReadWriteCloser, error) {
	p, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil, err
	}
	h, err := windows.CreateFile(
		p,
		windows.GENERIC_READ|windows.GENERIC_WRITE,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_FLAG_OVERLAPPED,
		0,
	)
	if err != nil {
		return nil, err
	}
	// 强制字节读模式：即使 mpv 的管道是 PIPE_TYPE_MESSAGE，也按字节流读取，
	// 避免大消息（如很长的 track-list 事件）触发 ERROR_MORE_DATA 分片。
	mode := uint32(windows.PIPE_READMODE_BYTE)
	_ = windows.SetNamedPipeHandleState(h, &mode, nil, nil)
	evR, e1 := windows.CreateEvent(nil, 1, 0, nil)
	evW, e2 := windows.CreateEvent(nil, 1, 0, nil)
	if e1 != nil || e2 != nil {
		if e1 == nil {
			windows.CloseHandle(evR)
		}
		if e2 == nil {
			windows.CloseHandle(evW)
		}
		windows.CloseHandle(h)
		return nil, errors.New("CreateEvent failed")
	}
	return &overlappedPipe{h: h, evR: evR, evW: evW}, nil
}

func (p *overlappedPipe) Read(b []byte) (int, error) {
	if len(b) == 0 {
		return 0, nil
	}
	if p.dead.Load() {
		return 0, io.EOF
	}
	p.rMu.Lock()
	defer p.rMu.Unlock()
	if p.dead.Load() {
		return 0, io.EOF
	}
	var n uint32
	ov := &windows.Overlapped{}
	ov.HEvent = p.evR
	_ = windows.ResetEvent(p.evR)
	err := windows.ReadFile(p.h, b, &n, ov)
	if err == windows.ERROR_IO_PENDING {
		if _, werr := windows.WaitForSingleObject(p.evR, windows.INFINITE); werr != nil {
			return 0, werr
		}
		err = windows.GetOverlappedResult(p.h, ov, &n, false)
	}
	if err != nil {
		if int(n) > 0 && (errors.Is(err, windows.ERROR_MORE_DATA) || errors.Is(err, windows.ERROR_IO_PENDING)) {
			return int(n), nil
		}
		if errors.Is(err, windows.ERROR_BROKEN_PIPE) || errors.Is(err, windows.ERROR_HANDLE_EOF) ||
			errors.Is(err, windows.ERROR_PIPE_NOT_CONNECTED) || errors.Is(err, windows.ERROR_NO_DATA) ||
			errors.Is(err, windows.ERROR_OPERATION_ABORTED) || errors.Is(err, windows.ERROR_INVALID_HANDLE) {
			return int(n), io.EOF
		}
		return int(n), err
	}
	if n == 0 {
		return 0, io.EOF
	}
	return int(n), nil
}

func (p *overlappedPipe) Write(b []byte) (int, error) {
	if p.dead.Load() {
		return 0, errors.New("pipe closed")
	}
	p.wMu.Lock()
	defer p.wMu.Unlock()
	if p.dead.Load() {
		return 0, errors.New("pipe closed")
	}
	total := 0
	for total < len(b) {
		var n uint32
		ov := &windows.Overlapped{}
		ov.HEvent = p.evW
		_ = windows.ResetEvent(p.evW)
		err := windows.WriteFile(p.h, b[total:], &n, ov)
		if err == windows.ERROR_IO_PENDING {
			if _, werr := windows.WaitForSingleObject(p.evW, windows.INFINITE); werr != nil {
				return total, werr
			}
			err = windows.GetOverlappedResult(p.h, ov, &n, false)
		}
		if err != nil {
			return total, err
		}
		if n == 0 {
			return total, io.ErrShortWrite
		}
		total += int(n)
	}
	return total, nil
}

func (p *overlappedPipe) Close() error {
	if p.dead.Swap(true) {
		return nil
	}
	// 取消所有未完成的异步 I/O（会唤醒阻塞中的 Read/Write），再关句柄与事件。
	_ = windows.CancelIoEx(p.h, nil)
	_ = windows.CloseHandle(p.h)
	_ = windows.CloseHandle(p.evR)
	_ = windows.CloseHandle(p.evW)
	return nil
}
