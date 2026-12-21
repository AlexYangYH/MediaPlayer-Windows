package main

import (
	"encoding/base64"
	"io"
	"net"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"

	qrcode "github.com/skip2/go-qrcode"
)

var (
	lanOnce sync.Once
	lanPort int
	lanMu   sync.Mutex
)

func lanConfigFormHTML() string {
	return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>服务器配置</title>
<style>
body{font-family:-apple-system,"Microsoft YaHei",sans-serif;background:#f4f4f5;display:flex;justify-content:center;align-items:center;min-height:100vh;margin:0}
.card{padding:2rem;width:90%;max-width:420px;text-align:center}
h2{margin-top:0;color:#333}
input,textarea{width:100%;padding:12px;margin:12px 0;border:1px solid #ccc;border-radius:6px;box-sizing:border-box;font-size:15px}
textarea{resize:vertical;min-height:100px}
.hint{text-align:left;color:#888;font-size:12px;margin:-8px 0 12px;line-height:1.5}
button{width:100%;padding:12px;background:#007bff;color:#fff;border:none;border-radius:6px;font-size:16px;cursor:pointer}
button:hover{background:#0056b3}
</style></head><body><div class="card">
<h2>欢迎使用</h2>
<p style="color:#666;font-size:14px;">请输入授权与位置信息</p>
<form action="/save" method="post">
<textarea name="server_url" placeholder="请在此粘贴服务商提供的授权码&#10;支持多个授权码，当主服务器宕机时，会自动切换到备用服务器" required></textarea>
<div class="hint">第一行为主服务器，每行填写一个。</div>
<input type="text" name="location" placeholder="安装位置（例如：13号楼一单元302），方便服务器识别设备。">
<button type="submit">保存配置</button>
</form></div></body></html>`
}

func lanSimpleHTML(title, message, color string) string {
	return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>` + title + `</title>
<style>body{font-family:-apple-system,"Microsoft YaHei",sans-serif;background:#f4f4f5;display:flex;justify-content:center;align-items:center;height:100vh;margin:0}
.card{background:#fff;padding:2rem;border-radius:12px;box-shadow:0 4px 6px rgba(0,0,0,.1);width:90%;max-width:400px;text-align:center}
h2{color:` + color + `;margin-top:0}p{color:#666;font-size:14px;white-space:pre-wrap}a{display:inline-block;margin-top:16px;padding:10px 24px;background:#007bff;color:#fff;text-decoration:none;border-radius:6px;font-size:14px}</style></head>
<body><div class="card"><h2>` + title + `</h2><p>` + message + `</p><a href="/">返回</a></div></body></html>`
}

// startConfigServer 在 9528 起依次尝试监听局域网配置页（最多 10 个端口）。
func startConfigServer(h *Host) int {
	lanOnce.Do(func() {
		for port := 9528; port <= 9537; port++ {
			ln, err := net.Listen("tcp", "0.0.0.0:"+itoa(port))
			if err != nil {
				continue
			}
			mux := http.NewServeMux()
			mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
				if r.Method == http.MethodGet && r.URL.Path == "/" {
					w.Header().Set("Content-Type", "text/html; charset=utf-8")
					_, _ = io.WriteString(w, lanConfigFormHTML())
					return
				}
				if r.Method == http.MethodPost && r.URL.Path == "/save" {
					_ = r.ParseForm()
					rawInput := strings.TrimSpace(r.FormValue("server_url"))
					location := strings.TrimSpace(r.FormValue("location"))
					w.Header().Set("Content-Type", "text/html; charset=utf-8")
					if rawInput == "" {
						w.WriteHeader(400)
						_, _ = io.WriteString(w, lanSimpleHTML("配置无效", "请输入配置信息", "#dc3545"))
						return
					}
					res, err := h.callJS("lanSave", []any{rawInput, location}, 12*time.Second)
					if err != nil {
						w.WriteHeader(400)
						_, _ = io.WriteString(w, lanSimpleHTML("配置无效", "所有配置信息均无效，请检查后重试", "#dc3545"))
						return
					}
					_ = res
					_, _ = io.WriteString(w, lanSimpleHTML("✅ 配置保存成功", "您的电脑端已收到配置并正在重新连接服务器，您可以关闭此页面了。", "#28a745"))
					return
				}
				w.WriteHeader(404)
				_, _ = io.WriteString(w, "Not Found")
			})
			srv := &http.Server{Handler: mux}
			lanMu.Lock()
			lanPort = port
			lanMu.Unlock()
			logLineHost(h, "INFO", "ConfigServer", "listening on "+itoa(port))
			go func() { _ = srv.Serve(ln) }()
			return
		}
	})
	lanMu.Lock()
	defer lanMu.Unlock()
	return lanPort
}

func logLineHost(h *Host, level, tag, msg string) {
	if h != nil {
		h.logLine(level, tag, msg)
	}
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var b [8]byte
	i := len(b)
	for n > 0 {
		i--
		b[i] = byte('0' + n%10)
		n /= 10
	}
	return string(b[i:])
}

// lanCand 是一个候选网卡 IPv4 地址。
type lanCand struct {
	name string
	ip   string
}

// virtualAdapterHints 是虚拟网卡/隧道网卡的名称特征（小写、子串匹配）。
// 这类网卡的 IP 往往是 172.x / 10.x / 100.x / 198.18.x 等，手机在同一个局域网里根本访问不到，必须排除。
var virtualAdapterHints = []string{
	"vethernet", "hyper-v", "vmware", "vmnet", "virtualbox", "vbox", "docker", "wsl",
	"host-only", "tap-windows", "tap-", "tun", "wintun", "wireguard", "tailscale", "zerotier",
	"clash", "mihomo", "sing-box", "singbox", "meta", "openvpn", "sangfor", "easyconnect",
	"anyconnect", "globalprotect", "npcap", "loopback", "bluetooth", "蓝牙", "isatap", "teredo",
	"ppp", " ras", "ras ", "vpn", "utun", "bridge", "hamachi", "radmin", "nebula", "oray",
	"sunlogin", "向日葵", "todesk", "蒲公英", "本地连接*", "local area connection*",
	"无线调试", "wi-fi direct", "wifi direct", "microsoft wi-fi direct",
}

// isVirtualAdapter 判断网卡名是否是虚拟/隧道/代理类网卡。
func isVirtualAdapter(name string) bool {
	l := strings.ToLower(strings.TrimSpace(name))
	for _, h := range virtualAdapterHints {
		if h == "" {
			continue
		}
		if strings.Contains(l, h) {
			return true
		}
	}
	return false
}

// adapterScore 给网卡名打分：越小越优先（有线 < 无线 < 其他未知物理网卡）。
func adapterScore(name string) int {
	l := strings.ToLower(strings.TrimSpace(name))
	switch {
	case strings.HasPrefix(l, "以太网"), strings.HasPrefix(l, "本地连接"), strings.HasPrefix(l, "ethernet"),
		strings.HasPrefix(l, "eth"), strings.HasPrefix(l, "en"), strings.Contains(l, "以太"):
		return 0
	case strings.HasPrefix(l, "wlan"), strings.HasPrefix(l, "wi-fi"), strings.HasPrefix(l, "wifi"),
		strings.HasPrefix(l, "wl"), strings.HasPrefix(l, "无线"), strings.Contains(l, "wireless"):
		return 1
	}
	return 2
}

// pickLanIP 从候选里挑出最可能是"内网地址"的那个：只接受 RFC1918 私网地址（192.168/10/172.16-31），
// 排除虚拟网卡；如果 defaultRouteIP 在候选里（即当前默认出口网卡），优先用它。
func pickLanIP(list []lanCand, defaultRouteIP string) string {
	var ok []lanCand
	for _, c := range list {
		ip := net.ParseIP(c.ip).To4()
		if ip == nil {
			continue
		}
		if !ip.IsPrivate() || ip.IsLinkLocalUnicast() || ip.IsLoopback() || ip.IsUnspecified() {
			continue
		}
		if isVirtualAdapter(c.name) {
			continue
		}
		ok = append(ok, c)
	}
	if len(ok) == 0 {
		return ""
	}
	if defaultRouteIP != "" {
		for _, c := range ok {
			if c.ip == defaultRouteIP {
				return c.ip
			}
		}
	}
	sort.SliceStable(ok, func(i, j int) bool { return adapterScore(ok[i].name) < adapterScore(ok[j].name) })
	return ok[0].ip
}

// defaultRouteIP 用一次 UDP "拨号"（不会真正发包）拿到系统默认出口网卡的 IP。
func defaultRouteIP() string {
	c, err := net.DialTimeout("udp4", "223.5.5.5:53", 300*time.Millisecond)
	if err != nil {
		return ""
	}
	defer c.Close()
	if ua, ok := c.LocalAddr().(*net.UDPAddr); ok && ua.IP != nil {
		if v4 := ua.IP.To4(); v4 != nil {
			return v4.String()
		}
	}
	return ""
}

// getLanIP 返回最可能的局域网（内网）IPv4 地址：优先有线网卡、排除虚拟网卡、只取私网地址。
func getLanIP() string {
	ifaces, err := net.Interfaces()
	if err != nil {
		return ""
	}
	var list []lanCand
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			ipnet, ok := a.(*net.IPNet)
			if !ok {
				continue
			}
			ip4 := ipnet.IP.To4()
			if ip4 == nil || ip4.IsLinkLocalUnicast() || ip4.IsLoopback() || ip4.IsUnspecified() {
				continue
			}
			if !ip4.IsPrivate() {
				continue
			}
			list = append(list, lanCand{iface.Name, ip4.String()})
		}
	}
	ip := pickLanIP(list, defaultRouteIP())
	if ip != "" {
		return ip
	}
	// 兜底：没有任何私网候选时，返回第一个非回环/非链路本地的 IPv4（总比 127.0.0.1 好）
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, _ := iface.Addrs()
		for _, a := range addrs {
			if ipnet, ok := a.(*net.IPNet); ok {
				if ip4 := ipnet.IP.To4(); ip4 != nil && !ip4.IsLinkLocalUnicast() && !ip4.IsLoopback() && !ip4.IsUnspecified() {
					return ip4.String()
				}
			}
		}
	}
	return ""
}

// getQrInfo 启动局域网配置服务器并生成配置页二维码（PNG data URL）。
func getQrInfo() map[string]any {
	port := startConfigServer(globalHost)
	ip := getLanIP()
	if ip == "" {
		ip = "127.0.0.1"
	}
	if port == 0 {
		port = 9528
	}
	url := "http://" + ip + ":" + itoa(port) + "/"
	dataURL := ""
	if png, err := qrcode.Encode(url, qrcode.Medium, 320); err == nil {
		dataURL = "data:image/png;base64," + base64.StdEncoding.EncodeToString(png)
	}
	return map[string]any{"url": url, "dataUrl": dataURL}
}
