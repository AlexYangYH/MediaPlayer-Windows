package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
)

const (
	AppName          = "MediaPlayer"
	AppVersion       = "1.0.11"
	AppVersionCode   = 100
	DefaultServerURL = "http://0.0.0.0:9527"
	DefaultUA        = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36"
)

// Prefs 与 renderer.js / Electron 版 config.json 中的 prefs 字段一一对应。
type Prefs struct {
	ShowChannelLogo    bool    `json:"show_channel_logo"`
	AutoStart          bool    `json:"auto_start"`
	ReverseChannelKeys bool    `json:"reverse_channel_keys"`
	ScaleMode          int     `json:"scale_mode"`
	DecoderMode        int     `json:"decoder_mode"`
	PlayerCore         int     `json:"player_core"`
	AudioPassthrough   bool    `json:"audio_passthrough"`
	EnablePip          bool    `json:"enable_pip"` // 历史字段（画中画已移除），保留仅为兼容旧 config.json
	TimeShowMode       int     `json:"time_show_mode"`
	GlobalProgressBar  int     `json:"global_progress_bar"`
	NetworkCacheMs     int     `json:"network_cache_ms"`
	EnableLog          bool    `json:"enable_log"`
	Volume             float64 `json:"volume"`
	Brightness         float64 `json:"brightness"`
}

func defaultPrefs() Prefs {
	return Prefs{ShowChannelLogo: true, Volume: 100, Brightness: 100}
}

// Config 是宿主进程关心的配置子集（完整配置由前端持有并以原始 JSON 落盘）。
type Config struct {
	ServerURL    string `json:"serverUrl"`
	AccessToken  string `json:"accessToken"`
	ClientStatus string `json:"clientStatus"`
	Prefs        Prefs  `json:"prefs"`
}

// configDir 返回配置目录（Windows: %APPDATA%\MediaPlayer；其他: $XDG_CONFIG_HOME 或 ~/.config 下的 MediaPlayer）。
func configDir() string {
	if d := os.Getenv("MP_CONFIG_DIR"); d != "" {
		return d
	}
	if appData := os.Getenv("APPDATA"); appData != "" {
		if filepath.Separator == '\\' {
			return filepath.Join(appData, AppName)
		}
	}
	if xdg := os.Getenv("XDG_CONFIG_HOME"); xdg != "" {
		return filepath.Join(xdg, AppName)
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".config", AppName)
}

func configPath() string { return filepath.Join(configDir(), "config.json") }

// loadConfigRaw 读取 config.json 原文（可能为空）。
func loadConfigRaw() []byte {
	b, err := os.ReadFile(configPath())
	if err != nil {
		return nil
	}
	return b
}

// saveConfigRaw 落盘 config.json（两空格缩进，原子替换）。
func saveConfigRaw(raw []byte) error {
	dir := configDir()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	var pretty bytes.Buffer
	if err := json.Indent(&pretty, raw, "", "  "); err != nil {
		pretty.Reset()
		pretty.Write(raw)
	}
	pretty.WriteByte('\n')
	tmp := filepath.Join(dir, "config.json.tmp")
	if err := os.WriteFile(tmp, pretty.Bytes(), 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, configPath())
}

// parseConfig 从原始 JSON 中解析宿主关心的字段（prefs 缺失字段用默认值）。
func parseConfig(raw []byte, out *Config) {
	*out = Config{Prefs: defaultPrefs()}
	if len(raw) == 0 {
		return
	}
	var tmp struct {
		ServerURL    string          `json:"serverUrl"`
		AccessToken  string          `json:"accessToken"`
		ClientStatus string          `json:"clientStatus"`
		Prefs        json.RawMessage `json:"prefs"`
	}
	if err := json.Unmarshal(raw, &tmp); err != nil {
		return
	}
	out.ServerURL = tmp.ServerURL
	out.AccessToken = tmp.AccessToken
	out.ClientStatus = tmp.ClientStatus
	p := defaultPrefs()
	if len(tmp.Prefs) > 0 {
		_ = json.Unmarshal(tmp.Prefs, &p)
	}
	out.Prefs = p
}
