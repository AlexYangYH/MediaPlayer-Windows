'use strict';
/**
 * 媒体播放桥接层：把主进程的 mpv（libmpv）播放核心封装成 MediaEngine 接口，
 * 供 renderer.js 调用。真正的播放由随包附带的 mpv.exe 完成（--wid 内嵌画面），
 * 本文件仅转发指令与事件。
 */
(function () {
  class MediaEngine {
    constructor(videoIgnored, handlers) {
      this.h = handlers || {};
      this.token = 0;
      this.started = false;
      this.alive = false;
      this.ended = false;
      this.info = '';
      this.duration = 0;
      this.timePos = 0;
      this.paused = false;
      this.tracks = { audio: [], sub: [] };
      this.streamType = '';
      this._pendingError = null;
      try {
        window.mp.player.onEvent((ev) => this._onEvent(ev));
      } catch (e) {
        console.error('[MediaEngine] bind player events failed', e);
      }
    }

    _fail(detail) {
      this.alive = false;
      const token = this.token;
      setTimeout(() => {
        if (token !== this.token) return;
        if (this.h.onError) this.h.onError('mpv', detail || '播放失败');
      }, 0);
    }

    _onEvent(ev) {
      if (!ev || !ev.type) return;
      switch (ev.type) {
        case 'start':
          this.started = false; this.ended = false; this.paused = false;
          this.duration = 0; this.timePos = 0;
          this.tracks = { audio: [], sub: [] };
          break;
        case 'loaded': {
          if (typeof ev.duration === 'number' && ev.duration > 0) this.duration = ev.duration;
          if (ev.tracks) {
            this.tracks = {
              audio: (ev.tracks.audio || []).map(t => ({ ...t })),
              sub: (ev.tracks.sub || []).map(t => ({ ...t }))
            };
          }
          if (ev.info) this.info = ev.info;
          if (this.h.onMeta) this.h.onMeta({ duration: this.duration, width: 0, height: 0 });
          if (this.h.onTracksChanged) this.h.onTracksChanged();
          if (this.h.onQuality && this.info) this.h.onQuality(this.info);
          break;
        }
        case 'playing':
          this.started = true; this.alive = true; this.ended = false;
          if (this.h.onBuffering) this.h.onBuffering(false);
          if (this.h.onPlaying) this.h.onPlaying(this.describe());
          break;
        case 'buffering':
          if (this.h.onBuffering) this.h.onBuffering(!!ev.on);
          break;
        case 'pause':
          this.paused = !!ev.paused;
          if (this.h.onPause) this.h.onPause(this.paused);
          break;
        case 'time':
          this.timePos = Number(ev.pos) || 0;
          if (ev.duration) this.duration = Number(ev.duration) || this.duration;
          if (this.h.onTime) this.h.onTime(this.timePos, this.duration);
          break;
        case 'ended':
          this.started = false; this.alive = false; this.ended = true;
          if (this.h.onEnded) this.h.onEnded();
          break;
        case 'error':
          this.started = false;
          this._fail(ev.detail || '播放失败');
          break;
        default:
          break;
      }
    }

    /** 开始播放；返回引擎标识（固定 'mpv'） */
    play(url, opts = {}) {
      const token = ++this.token;
      this.started = false;
      this.alive = true;
      this.ended = false;
      this.paused = false;
      this.duration = 0;
      this.timePos = 0;
      this.info = '';
      this.streamType = opts.streamType || '';
      const req = {
        url,
        userAgent: opts.userAgent || '',
        customHeaders: opts.customHeaders || '',
        streamType: opts.streamType || '',
        voPref: Number(opts.voPref) | 0,
        hwdecMode: Number(opts.hwdecMode) | 0,
        cacheMs: Number(opts.cacheMs) | 0,
        passthrough: !!opts.passthrough,
        startTime: Number(opts.startTime) || 0,
        isDirect: opts.isDirect != null ? !!opts.isDirect : /^https?:\/\//i.test(String(url))
      };
      window.mp.player.play(req).then((r) => {
        if (token !== this.token) return;
        if (r && r.ok === false) this._fail(r.error || '播放失败');
      }).catch((e) => {
        if (token !== this.token) return;
        this._fail(String(e && e.message || e));
      });
      return 'mpv';
    }

    stop() {
      this.token++;
      this.started = false;
      this.alive = false;
      try { window.mp.player.stop(); } catch (_) { /* ignore */ }
    }

    isAlive() { return this.alive; }
    describe() { return this.info || 'mpv'; }

    getAudioTracks() { return (this.tracks.audio || []).map(t => ({ ...t })); }
    getSubtitleTracks() { return (this.tracks.sub || []).map(t => ({ ...t })); }

    selectAudioTrack(index) {
      const t = (this.tracks.audio || []).find(x => x.index === index);
      if (!t) return null;
      try { window.mp.player.setAudioTrack(t.id); } catch (_) { /* ignore */ }
      this.tracks.audio.forEach(x => { x.active = x.id === t.id; });
      if (this.h.onTracksChanged) this.h.onTracksChanged();
      return { id: t.id, label: t.label };
    }

    selectSubtitleTrack(index) {
      if (index < 0) {
        try { window.mp.player.setSubtitleTrack(null); } catch (_) { /* ignore */ }
        this.tracks.sub.forEach(x => { x.active = false; });
        if (this.h.onTracksChanged) this.h.onTracksChanged();
        return { id: -1, label: '关闭字幕' };
      }
      const t = (this.tracks.sub || []).find(x => x.index === index);
      if (!t) return null;
      try { window.mp.player.setSubtitleTrack(t.id); } catch (_) { /* ignore */ }
      this.tracks.sub.forEach(x => { x.active = x.id === t.id; });
      if (this.h.onTracksChanged) this.h.onTracksChanged();
      return { id: t.id, label: t.label };
    }

    pause(paused) {
      this.paused = !!paused;
      return window.mp.player.pause(!!paused);
    }
    isPaused() { return !!this.paused; }
    seek(time) {
      const t = Math.max(0, Number(time) || 0);
      this.timePos = t;
      return window.mp.player.seek(t);
    }
    getTimePos() { return this.timePos || 0; }
    getDuration() { return this.duration || 0; }

    // 以下为 mpv 运行时属性设置
    setVolume(v) { try { return window.mp.player.setVolume(v); } catch (_) { return Promise.resolve(); } }
    setBrightness(v) { try { return window.mp.player.setBrightness(v); } catch (_) { return Promise.resolve(); } }
    setScaleMode(mode) { try { return window.mp.player.setScaleMode(Number(mode) || 0); } catch (_) { return Promise.resolve(); } }
  }

  window.MediaEngine = MediaEngine;
})();