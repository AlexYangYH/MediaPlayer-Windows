//go:build windows

package main

import (
	"errors"
	"sync/atomic"
	"unsafe"

	"golang.org/x/sys/windows"
)

// OPENFILENAMEW 结构（comdlg32!GetOpenFileNameW），64 位 Windows 下按自然对齐排布。
type openFileNameW struct {
	lStructSize       uint32
	hwndOwner         uintptr
	hInstance         uintptr
	lpstrFilter       *uint16
	lpstrCustomFilter *uint16
	nMaxCustFilter    uint32
	nFilterIndex      uint32
	lpstrFile         *uint16
	nMaxFile          uint32
	lpstrFileTitle    *uint16
	nMaxFileTitle     uint32
	lpstrInitialDir   *uint16
	lpstrTitle        *uint16
	flags             uint32
	nFileOffset       uint16
	nFileExtension    uint16
	lpstrDefExt       *uint16
	lCustData         uintptr
	lpfnHook          uintptr
	lpTemplateName    *uint16
	pvReserved        unsafe.Pointer
	dwReserved        uint32
	flagsEx           uint32
}

var (
	comdlg32              = windows.NewLazySystemDLL("comdlg32.dll")
	pGetOpenFileNameW     = comdlg32.NewProc("GetOpenFileNameW")
	mainHwndForFileDialog atomic.Uintptr
)

func setMainHwndForDialog(h uintptr) { mainHwndForFileDialog.Store(h) }

// pickM3UFile 弹出系统“打开文件”对话框选择本地 .m3u/.m3u8 文件；用户取消时返回空路径和 nil 错误。
func pickM3UFile() (string, error) {
	if err := pGetOpenFileNameW.Find(); err != nil {
		return "", errors.New("当前系统不支持文件选择对话框")
	}
	buf := make([]uint16, 32768)

	filter := make([]uint16, 0, 96)
	for _, part := range []string{"M3U 播放列表", "*.m3u;*.m3u8", "所有文件", "*.*"} {
		u, err := windows.UTF16FromString(part)
		if err != nil {
			return "", err
		}
		filter = append(filter, u...)
	}
	filter = append(filter, 0)

	title, _ := windows.UTF16PtrFromString("选择 M3U 播放列表")
	defExt, _ := windows.UTF16PtrFromString("m3u")

	ofn := openFileNameW{
		lStructSize:    uint32(unsafe.Sizeof(openFileNameW{})),
		hwndOwner:      mainHwndForFileDialog.Load(),
		lpstrFilter:    &filter[0],
		nFilterIndex:   1,
		lpstrFile:      &buf[0],
		nMaxFile:       uint32(len(buf)),
		lpstrTitle:     title,
		lpstrDefExt:    defExt,
		flags:          0x00080000 | 0x00001000 | 0x00000800 | 0x00000008 | 0x00000004, // EXPLORER|FILEMUSTEXIST|PATHMUSTEXIST|NOCHANGEDIR|HIDEREADONLY
	}
	r, _, _ := pGetOpenFileNameW.Call(uintptr(unsafe.Pointer(&ofn)))
	if r == 0 {
		return "", nil
	}
	return windows.UTF16ToString(buf), nil
}