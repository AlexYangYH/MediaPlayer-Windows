//go:build !windows

package main

import "errors"

func setMainHwndForDialog(uintptr) {}

func pickM3UFile() (string, error) {
	return "", errors.New("当前平台不支持图形文件选择对话框")
}