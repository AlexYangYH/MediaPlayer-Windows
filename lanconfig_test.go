package main

import "testing"

func TestPickLanIP(t *testing.T) {
	cases := []struct {
		name string
		list []lanCand
		def  string
		want string
	}{
		{"prefer wired over wireless",
			[]lanCand{{"WLAN", "192.168.1.23"}, {"以太网", "192.168.1.10"}}, "", "192.168.1.10"},
		{"skip virtual adapters (WSL / VMware / Clash / Tailscale / VPN)",
			[]lanCand{{"vEthernet (WSL)", "172.20.16.1"}, {"VMware Network Adapter VMnet8", "192.168.56.1"},
				{"Clash", "198.18.0.1"}, {"Tailscale", "100.101.102.103"}, {"以太网", "192.168.31.88"}}, "", "192.168.31.88"},
		{"only-private: ignore public / link-local",
			[]lanCand{{"以太网", "203.0.113.5"}, {"以太网 2", "169.254.10.2"}, {"WLAN", "10.0.0.7"}}, "", "10.0.0.7"},
		{"prefer default route ip among physical adapters",
			[]lanCand{{"以太网", "192.168.1.10"}, {"WLAN", "192.168.1.23"}}, "192.168.1.23", "192.168.1.23"},
		{"default route pointing to virtual ip is ignored",
			[]lanCand{{"Meta", "198.18.0.1"}, {"以太网", "192.168.1.10"}}, "198.18.0.1", "192.168.1.10"},
		{"chinese legacy names",
			[]lanCand{{"本地连接* 1", "192.168.137.1"}, {"本地连接", "192.168.2.5"}}, "", "192.168.2.5"},
		{"no candidate", []lanCand{{"Clash", "198.18.0.1"}, {"Loopback", "127.0.0.1"}}, "", ""},
	}
	for _, c := range cases {
		if got := pickLanIP(c.list, c.def); got != c.want {
			t.Errorf("%s: got %q want %q", c.name, got, c.want)
		}
	}
}
