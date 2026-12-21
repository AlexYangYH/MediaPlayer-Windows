//go:build !windows

package main

import (
	"io"
	"net"
)

func dialNamedPipe(path string) (io.ReadWriteCloser, error) {
	return net.Dial("unix", path)
}
