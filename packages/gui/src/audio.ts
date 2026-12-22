/**
 * Lightweight browser microphone recorder that outputs standard 16 kHz mono 16-bit PCM WAV.
 * Works across Electron, Chrome, Safari, and Firefox and is accepted natively by
 * whisper.cpp, parakeet-mlx, mlx_whisper, Speaches, Cohere, and OpenAI-compatible STT servers
 * without requiring ffmpeg.
 */

export interface ActiveRecording {
  stop: () => Promise<Blob>;
  cancel: () => void;
  getLevel: () => number;
}

const TARGET_SAMPLE_RATE = 16_000;
const MAX_RECORDING_SECONDS = 600; // 10 minutes (~19 MB 16 kHz mono 16-bit WAV, safely under 25 MB server cap)

function downsample(buffer: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate || fromRate <= 0) return buffer;
  const ratio = fromRate / toRate;
  const newLen = Math.max(1, Math.round(buffer.length / ratio));
  const result = new Float32Array(newLen);
  for (let i = 0; i < newLen; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(buffer.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let j = start; j < end; j++) {
      sum += buffer[j]!;
      count++;
    }
    result[i] = count > 0 ? sum / count : (buffer[start] ?? 0);
  }
  return result;
}

function encodeWav(samples: Float32Array, sampleRate: number): Blob {
  const numBytes = samples.length * 2;
  const buffer = new ArrayBuffer(44 + numBytes);
  const view = new DataView(buffer);

  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + numBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // 16-bit
  writeStr(36, 'data');
  view.setUint32(40, numBytes, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]!));
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
    offset += 2;
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

export async function startWavRecording(options: { maxDurationSec?: number; onMaxDuration?: () => void } = {}): Promise<ActiveRecording> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error('Microphone capture is not available in this browser environment.');
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
  });

  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new AudioCtx();
  if (ctx.state === 'suspended') {
    await ctx.resume();
  }
  const source = ctx.createMediaStreamSource(stream);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 256;
  const levelData = new Uint8Array(analyser.frequencyBinCount);

  // ScriptProcessorNode is broadly supported across Electron & browsers without needing separate worklet files
  const processor = ctx.createScriptProcessor(4096, 1, 1);
  const chunks: Float32Array[] = [];
  let totalSamples = 0;
  const maxSamples = Math.max(1, Math.floor((options.maxDurationSec ?? MAX_RECORDING_SECONDS) * (ctx.sampleRate || 44100)));
  let maxNotified = false;
  let closed = false;

  processor.onaudioprocess = (ev: AudioProcessingEvent) => {
    if (closed) return;
    if (totalSamples >= maxSamples) {
      if (!maxNotified) {
        maxNotified = true;
        options.onMaxDuration?.();
      }
      return;
    }
    const input = ev.inputBuffer.getChannelData(0);
    const remaining = maxSamples - totalSamples;
    const copy = remaining < input.length ? new Float32Array(input.subarray(0, remaining)) : new Float32Array(input);
    chunks.push(copy);
    totalSamples += copy.length;
    if (totalSamples >= maxSamples && !maxNotified) {
      maxNotified = true;
      options.onMaxDuration?.();
    }
  };

  source.connect(analyser);
  analyser.connect(processor);
  processor.connect(ctx.destination);

  const cleanup = () => {
    if (closed) return;
    closed = true;
    try { processor.disconnect(); } catch { /* ignore */ }
    try { analyser.disconnect(); } catch { /* ignore */ }
    try { source.disconnect(); } catch { /* ignore */ }
    for (const track of stream.getTracks()) track.stop();
    void ctx.close().catch(() => {});
  };

  return {
    getLevel(): number {
      if (closed) return 0;
      analyser.getByteTimeDomainData(levelData);
      let peak = 0;
      for (let i = 0; i < levelData.length; i++) {
        const v = Math.abs(levelData[i]! - 128) / 128;
        if (v > peak) peak = v;
      }
      return Math.min(1, peak * 2.2);
    },
    cancel() {
      chunks.length = 0;
      cleanup();
    },
    async stop(): Promise<Blob> {
      const sampleRate = ctx.sampleRate || 44100;
      cleanup();
      const totalLen = chunks.reduce((acc, c) => acc + c.length, 0);
      if (totalLen === 0) {
        throw new Error('No audio was captured. Check microphone permissions and try speaking again.');
      }
      const merged = new Float32Array(totalLen);
      let pos = 0;
      for (const c of chunks) {
        merged.set(c, pos);
        pos += c.length;
      }
      const resampled = downsample(merged, sampleRate, TARGET_SAMPLE_RATE);
      return encodeWav(resampled, TARGET_SAMPLE_RATE);
    },
  };
}

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((ev: { results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
  onerror: ((ev: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

export function browserSpeechSupported(): boolean {
  const w = window as unknown as { SpeechRecognition?: unknown; webkitSpeechRecognition?: unknown };
  return Boolean(w.SpeechRecognition || w.webkitSpeechRecognition);
}

export function startBrowserSpeechRecognition(
  language: string | undefined,
  onTranscript: (text: string, isFinal: boolean) => void,
  onError: (msg: string) => void,
  onEnd: () => void,
): { stop: () => void; cancel: () => void } {
  const w = window as unknown as {
    SpeechRecognition?: new () => SpeechRecognitionLike;
    webkitSpeechRecognition?: new () => SpeechRecognitionLike;
  };
  const Ctor = w.SpeechRecognition || w.webkitSpeechRecognition;
  if (!Ctor) {
    throw new Error('Browser SpeechRecognition is not supported here. Configure a local Whisper/Parakeet/Cohere model in Settings → Voice & Dictation.');
  }
  const rec = new Ctor();
  rec.continuous = true;
  rec.interimResults = true;
  if (language && language !== 'auto') rec.lang = language;

  rec.onresult = ev => {
    let full = '';
    let isFinal = true;
    for (let i = 0; i < ev.results.length; i++) {
      const res = ev.results[i]!;
      full += res[0].transcript;
      if (!res.isFinal) isFinal = false;
    }
    onTranscript(full.trim(), isFinal);
  };
  rec.onerror = ev => {
    onError(`Speech recognition error: ${ev.error}`);
  };
  rec.onend = () => {
    onEnd();
  };
  rec.start();

  return {
    stop: () => rec.stop(),
    cancel: () => rec.abort(),
  };
}
