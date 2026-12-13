// Audio engine: holds decoded buffers and plays pads with low latency.
import type { Pad, Zone } from '../types';
import { HH_HALF, HH_OPEN } from '../types';
import { BUILTINS, renderBuiltin } from './synth';
import { getSample } from './sampleDb';

export type HitSource = 'serial' | 'midi' | 'key' | 'ui' | 'score' | 'remote';
export type HitListener = (padId: string, velocity: number, zone: Zone, source: HitSource) => void;

export interface PlayOpts {
  /** AudioContext time to play at (default: now) */
  when?: number;
  /** hi-hat openness for this hit only (scores), overrides the pedal */
  hat?: number;
  /** don't notify hit listeners (guide notes in practice mode) */
  silentUI?: boolean;
}

class Engine {
  readonly ctx: AudioContext;
  private master: GainNode;
  /** Trial gate: 0 silences everything after the trial session ends. */
  private gate: GainNode;
  private buffers = new Map<string, AudioBuffer>();
  private loading = new Map<string, Promise<AudioBuffer | null>>();
  private rr = new Map<string, number>();
  private listeners = new Set<HitListener>();
  /** Last playing source per pad, so open hi-hat can be choked by closed etc. */
  private voices = new Map<string, { src: AudioBufferSourceNode; gain: GainNode }>();

  constructor() {
    this.ctx = new AudioContext({ latencyHint: 'interactive' });
    const limiter = this.ctx.createDynamicsCompressor();
    limiter.threshold.value = -6;
    limiter.knee.value = 0;
    limiter.ratio.value = 20;
    limiter.attack.value = 0.002;
    limiter.release.value = 0.1;
    this.master = this.ctx.createGain();
    this.master.gain.value = 0.8;
    this.gate = this.ctx.createGain();
    this.master.connect(this.gate).connect(limiter).connect(this.ctx.destination);
  }

  /** Silence (true) or restore (false) all output — used when a trial session ends. */
  setLocked(locked: boolean) {
    this.gate.gain.setTargetAtTime(locked ? 0 : 1, this.ctx.currentTime, 0.02);
  }

  async loadBuiltins(): Promise<void> {
    await Promise.all(
      BUILTINS.map(async (def) => {
        if (!this.buffers.has(def.id)) this.buffers.set(def.id, await renderBuiltin(def));
      })
    );
  }

  private bundled = new Map<string, string>();

  /** Register the bundled acoustic samples (public/samples). They load on demand via ensure(). */
  registerBundled(items: { id: string; file: string }[]) {
    for (const it of items) this.bundled.set(it.id, it.file);
  }

  /** XHR (not fetch) so it also works from file:// in the packaged app. */
  private fetchFile(url: string): Promise<ArrayBuffer> {
    return new Promise((resolve, reject) => {
      const x = new XMLHttpRequest();
      x.open('GET', url);
      x.responseType = 'arraybuffer';
      x.onload = () => ((x.status === 200 || x.status === 0) && x.response ? resolve(x.response) : reject(new Error(url)));
      x.onerror = () => reject(new Error(url));
      x.send();
    });
  }

  /** Load many samples (e.g. everything the current kit uses). */
  preload(ids: string[]): Promise<unknown> {
    return Promise.all(ids.map((id) => this.ensure(id)));
  }

  /** Decode a user file. Returns the decoded buffer (throws if not audio). */
  async decode(data: ArrayBuffer): Promise<AudioBuffer> {
    return this.ctx.decodeAudioData(data.slice(0));
  }

  setBuffer(id: string, buf: AudioBuffer) {
    this.buffers.set(id, buf);
  }

  forget(id: string) {
    this.buffers.delete(id);
  }

  has(id: string) {
    return this.buffers.has(id);
  }

  /** Ensure a sample is decoded: bundled file or user sample from storage. */
  ensure(id: string): Promise<AudioBuffer | null> {
    const b = this.buffers.get(id);
    if (b) return Promise.resolve(b);
    let p = this.loading.get(id);
    if (!p) {
      const file = this.bundled.get(id);
      const data = file ? this.fetchFile('samples/' + file) : getSample(id);
      p = data
        .then((d) => (d ? this.decode(d) : null))
        .then((buf) => {
          if (buf) this.buffers.set(id, buf);
          return buf;
        })
        .catch(() => null)
        .finally(() => this.loading.delete(id));
      this.loading.set(id, p);
    }
    return p;
  }

  setMaster(v: number) {
    this.master.gain.setTargetAtTime(Math.max(0, Math.min(1, v / 100)), this.ctx.currentTime, 0.01);
  }

  resume() {
    if (this.ctx.state !== 'running') void this.ctx.resume();
  }

  onHit(fn: HitListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Pick which sample to play for this hit. */
  /** Hi-hat pedal openness per pad: 0 = closed … 1 = open */
  private pedal = new Map<string, number>();
  private pedalListeners = new Set<(padId: string, openness: number) => void>();

  setPedal(padId: string, openness: number) {
    const o = Math.max(0, Math.min(1, openness));
    this.pedal.set(padId, o);
    this.pedalListeners.forEach((fn) => fn(padId, o));
  }

  getPedal(padId: string): number {
    return this.pedal.get(padId) ?? 0;
  }

  onPedal(fn: (padId: string, openness: number) => void): () => void {
    this.pedalListeners.add(fn);
    return () => this.pedalListeners.delete(fn);
  }

  /** Stop a ringing sound quickly (closing the hi-hat, grabbing a cymbal). */
  choke(padId: string) {
    const v = this.voices.get(padId);
    if (!v) return;
    const t = this.ctx.currentTime;
    v.gain.gain.cancelScheduledValues(t);
    v.gain.gain.setValueAtTime(v.gain.gain.value, t);
    v.gain.gain.linearRampToValueAtTime(0, t + 0.06);
    try {
      v.src.stop(t + 0.08);
    } catch {
      /* already stopped */
    }
    this.voices.delete(padId);
  }

  /** Sounds for a zone. Hi-hat head hits follow the pedal; a rim hit without rim sounds uses the head sounds. */
  layers(pad: Pad, zone: Zone, hat?: number): string[] {
    if (zone === 'pedal') return pad.chickSamples ?? [];
    if (zone === 'rim' && pad.rimSamples?.length) return pad.rimSamples;
    const o = hat ?? this.getPedal(pad.id);
    if (o >= HH_OPEN && pad.openSamples?.length) return pad.openSamples;
    if (o >= HH_HALF && pad.halfSamples?.length) return pad.halfSamples;
    return pad.samples;
  }

  private pick(pad: Pad, list: string[], zone: Zone, velocity: number): string | null {
    const n = list.length;
    if (n === 0) return null;
    if (n === 1) return list[0];
    if (pad.mode === 'vel') {
      const i = Math.min(n - 1, Math.floor(((Math.max(1, velocity) - 1) * n) / 127));
      return list[i];
    }
    if (pad.mode === 'rr') {
      const key = pad.id + ':' + zone;
      const i = (this.rr.get(key) ?? -1) + 1;
      this.rr.set(key, i % n);
      return list[i % n];
    }
    return list[Math.floor(Math.random() * n)];
  }

  /** Play a pad. velocity 1–127. */
  play(pad: Pad, velocity: number, source: HitSource = 'ui', zone: Zone = 'head', opts: PlayOpts = {}) {
    this.resume();
    const v = Math.max(1, Math.min(127, Math.round(velocity)));
    const now = this.ctx.currentTime;
    const t = Math.max(now, opts.when ?? now);
    if (!opts.silentUI) {
      const notify = () => this.listeners.forEach((fn) => fn(pad.id, v, zone, source));
      if (t - now > 0.004) setTimeout(notify, (t - now) * 1000);
      else notify();
    }
    const list = this.layers(pad, zone, opts.hat);
    const id = this.pick(pad, list, zone, v);
    if (!id) return;
    const buf = this.buffers.get(id);
    if (!buf) {
      void this.ensure(id);
      return;
    }
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = Math.pow(2, pad.pitch / 12);
    const g = this.ctx.createGain();
    // With 3+ velocity layers the recordings already carry the dynamics, so only shade within a layer.
    const layered = pad.mode === 'vel' && list.length >= 3;
    const velGain = layered ? 0.6 + 0.4 * (v / 127) : Math.pow(v / 127, 1.6);
    g.gain.value = (pad.volume / 100) * velGain;
    const tn = pad.tone;
    if (tn && (tn.low || tn.mid || tn.high)) {
      // simple 3-band EQ: low shelf (body), mid bell (boxiness), high shelf (attack / click)
      const lo = this.ctx.createBiquadFilter();
      lo.type = 'lowshelf'; lo.frequency.value = 100; lo.gain.value = tn.low;
      const mi = this.ctx.createBiquadFilter();
      mi.type = 'peaking'; mi.frequency.value = 450; mi.Q.value = 1; mi.gain.value = tn.mid;
      const hi = this.ctx.createBiquadFilter();
      hi.type = 'highshelf'; hi.frequency.value = 3500; hi.gain.value = tn.high;
      // keep the overall level steady when boosting
      const boost = Math.max(0, tn.low, tn.high) * 0.5;
      g.gain.value *= Math.pow(10, -boost / 20);
      src.connect(lo).connect(mi).connect(hi).connect(g).connect(this.master);
    } else {
      src.connect(g).connect(this.master);
    }

    // Same pad re-hit: fade the previous voice to avoid build-up on cymbals/hats.
    // A closed hi-hat (or foot chick) in a score means the pedal closed: choke the ringing open hat.
    const prev = this.voices.get(pad.id);
    if (prev) {
      const closesHat = opts.hat !== undefined && opts.hat < HH_HALF && (pad.openSamples?.length ?? 0) > 0;
      if (closesHat || (zone === 'pedal' && source === 'score')) prev.gain.gain.setTargetAtTime(0, t, 0.015);
      else if (source !== 'ui' && zone !== 'pedal') prev.gain.gain.setTargetAtTime(prev.gain.gain.value * 0.5, t, 0.03);
    }
    if (zone !== 'pedal') {
      this.voices.set(pad.id, { src, gain: g });
      src.onended = () => {
        if (this.voices.get(pad.id)?.src === src) this.voices.delete(pad.id);
      };
    }
    src.start(t);
  }

  /** Metronome click at an AudioContext time. */
  click(when: number, accent: boolean, volume = 0.6) {
    const o = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    o.type = 'square';
    o.frequency.value = accent ? 1760 : 1175;
    g.gain.setValueAtTime(0, when);
    g.gain.linearRampToValueAtTime(volume * (accent ? 0.35 : 0.22), when + 0.001);
    g.gain.exponentialRampToValueAtTime(0.0001, when + 0.05);
    o.connect(g).connect(this.ctx.destination);
    o.start(when);
    o.stop(when + 0.06);
  }

  /** Preview a single sample (library page). Returns a stop function. */
  preview(id: string, onEnd: () => void): () => void {
    this.resume();
    let src: AudioBufferSourceNode | null = null;
    let stopped = false;
    void this.ensure(id).then((buf) => {
      if (!buf || stopped) return onEnd();
      src = this.ctx.createBufferSource();
      src.buffer = buf;
      const g = this.ctx.createGain();
      g.gain.value = 0.8;
      src.connect(g).connect(this.master);
      src.onended = () => onEnd();
      src.start();
    });
    return () => {
      stopped = true;
      try {
        src?.stop();
      } catch {
        /* already stopped */
      }
    };
  }

  /** Little peak waveform for drawing, normalized 0–1. */
  peaks(id: string, bins = 40): number[] | null {
    const buf = this.buffers.get(id);
    if (!buf) return null;
    const d = buf.getChannelData(0);
    const step = Math.max(1, Math.floor(d.length / bins));
    const out: number[] = [];
    let max = 0;
    for (let b = 0; b < bins; b++) {
      let m = 0;
      for (let i = b * step; i < Math.min(d.length, (b + 1) * step); i++) m = Math.max(m, Math.abs(d[i]));
      out.push(m);
      max = Math.max(max, m);
    }
    return out.map((m) => (max > 0 ? m / max : 0));
  }
}

export const engine = new Engine();
