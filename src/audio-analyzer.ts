import type { AudioStatsSnapshot } from './types';

const SILENCE_FRAME = Buffer.from([0xf8, 0xff, 0xfe]);
const SPEAKING_WINDOW_MS = 250;
const RATE_WINDOW_MS = 1000;

interface OpusDecoderLike {
  decode(buffer: Buffer): Buffer;
  delete(): void;
}

export class AudioAnalyzer {
  private packetsReceived = 0;
  private bytesReceived = 0;
  private decryptErrors = 0;
  private droppedByFault = 0;
  private sequenceGaps = 0;
  private lastSeq: number | null = null;
  private lastPacketTimeMs: number | null = null;
  private maxSilenceMs = 0;
  private lastRms = 0;
  private peakRms = 0;
  private maxSamplePeak = 0;
  private recentPackets: Array<{ ts: number; bytes: number }> = [];
  private decoder: OpusDecoderLike | null = null;
  private readonly opusDecodingEnabled: boolean;

  constructor(enableOpusDecode = true) {
    let loaded = false;
    if (enableOpusDecode) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const OpusScript = require('opusscript') as {
          new (rate: number, channels: number, app: number): OpusDecoderLike;
          Application: { AUDIO: number };
        };
        this.decoder = new OpusScript(48000, 2, OpusScript.Application.AUDIO);
        loaded = true;
      } catch {
        this.decoder = null;
        loaded = false;
      }
    }
    this.opusDecodingEnabled = loaded;
  }

  public recordPacket(seq: number, opusPayload: Buffer, rawBytes: number): void {
    const now = Date.now();
    this.packetsReceived += 1;
    this.bytesReceived += rawBytes;

    if (this.lastSeq !== null) {
      const expected = (this.lastSeq + 1) & 0xffff;
      if (seq !== expected) {
        const diff = (seq - expected) & 0xffff;
        if (diff > 0 && diff < 1000) {
          this.sequenceGaps += diff;
        }
      }
    }
    this.lastSeq = seq;

    if (this.lastPacketTimeMs !== null) {
      const gap = now - this.lastPacketTimeMs;
      if (gap > this.maxSilenceMs) {
        this.maxSilenceMs = gap;
      }
    }
    this.lastPacketTimeMs = now;

    this.recentPackets.push({ ts: now, bytes: rawBytes });
    this.pruneWindow(now);

    if (opusPayload.equals(SILENCE_FRAME)) {
      this.lastRms = 0;
      return;
    }

    if (this.decoder) {
      try {
        const pcm = this.decoder.decode(opusPayload);
        const sampleCount = Math.floor(pcm.length / 2);
        if (sampleCount > 0) {
          let sumSq = 0;
          let peak = 0;
          for (let i = 0; i < sampleCount; i++) {
            const sample = pcm.readInt16LE(i * 2) / 32768;
            sumSq += sample * sample;
            const abs = Math.abs(sample);
            if (abs > peak) {
              peak = abs;
            }
          }
          const rms = Math.sqrt(sumSq / sampleCount);
          this.lastRms = rms;
          if (rms > this.peakRms) {
            this.peakRms = rms;
          }
          if (peak > this.maxSamplePeak) {
            this.maxSamplePeak = peak;
          }
        }
      } catch {
        // Non-Opus test payload or corrupt packet; keep byte/packet counts intact.
      }
    }
  }

  public recordDecryptError(): void {
    this.decryptErrors += 1;
  }

  public recordDroppedPacket(): void {
    this.droppedByFault += 1;
  }

  public reset(): void {
    this.packetsReceived = 0;
    this.bytesReceived = 0;
    this.decryptErrors = 0;
    this.droppedByFault = 0;
    this.sequenceGaps = 0;
    this.lastSeq = null;
    this.lastPacketTimeMs = null;
    this.maxSilenceMs = 0;
    this.lastRms = 0;
    this.peakRms = 0;
    this.maxSamplePeak = 0;
    this.recentPackets = [];
  }

  public getStats(): AudioStatsSnapshot {
    const now = Date.now();
    this.pruneWindow(now);

    let windowBytes = 0;
    for (const pkt of this.recentPackets) {
      windowBytes += pkt.bytes;
    }

    const isSpeaking =
      this.lastPacketTimeMs !== null && now - this.lastPacketTimeMs <= SPEAKING_WINDOW_MS;

    return {
      packetsReceived: this.packetsReceived,
      bytesReceived: this.bytesReceived,
      decryptErrors: this.decryptErrors,
      droppedByFault: this.droppedByFault,
      sequenceGaps: this.sequenceGaps,
      packetsPerSec: this.recentPackets.length,
      bytesPerSec: windowBytes,
      isSpeaking,
      lastRms: Number(this.lastRms.toFixed(5)),
      peakRms: Number(this.peakRms.toFixed(5)),
      maxSamplePeak: Number(this.maxSamplePeak.toFixed(5)),
      maxSilenceMs: this.maxSilenceMs,
      lastPacketAt: this.lastPacketTimeMs ? new Date(this.lastPacketTimeMs).toISOString() : null,
      opusDecodingEnabled: this.opusDecodingEnabled,
    };
  }

  public dispose(): void {
    try {
      this.decoder?.delete();
    } catch {
      // Ignore cleanup errors
    }
    this.decoder = null;
  }

  private pruneWindow(now: number): void {
    const cutoff = now - RATE_WINDOW_MS;
    while (this.recentPackets.length > 0 && this.recentPackets[0].ts < cutoff) {
      this.recentPackets.shift();
    }
  }
}
