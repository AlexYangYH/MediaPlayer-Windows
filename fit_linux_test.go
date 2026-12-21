//go:build linux

package main

type fitCaptureUI struct {
	stubUI
	onFit func(float64)
}

func (f *fitCaptureUI) FitVideoAspect(a float64) {
	if f.onFit != nil {
		f.onFit(a)
	}
}
