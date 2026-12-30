import crypto from 'node:crypto';
import dgram from 'node:dgram';
import { AudioAnalyzer } from './audio-analyzer';
import { MockState } from './state';

const RTP_OPUS_PAYLOAD_TYPE = 120;
const HEADER_EXTENSION_MAGIC = Buffer.from([0xbe, 0xde]);
const AUTH_TAG_LENGTH = 16;
const NONCE_PADDING_LENGTH = 4;

interface RegisteredUdpSession {
  ssrc: number;
  secretKey: Buffer | null;
  encryptionMode: string | null;
  onDiscovered?: (address: string, port: number) => void;
  onPacket?: () => void;
}

export class VoiceUdpServer {
  private readonly socket: dgram.Socket;
  private readonly sessionsBySsrc = new Map<number, RegisteredUdpSession>();
  private port = 0;

  constructor(
    private readonly state: MockState,
    private readonly analyzer: AudioAnalyzer
  ) {
    this.socket = dgram.createSocket('udp4');
    this.socket.on('message', (msg, rinfo) => this.handleMessage(msg, rinfo));
    this.socket.on('error', (err) => {
      this.state.log('VOICE', `UDP socket error: ${err.message}`);
    });
  }

  public async start(host = '127.0.0.1', port = 0): Promise<number> {
    return new Promise((resolve, reject) => {
      this.socket.once('error', reject);
      this.socket.bind(port, host, () => {
        this.socket.off('error', reject);
        const addr = this.socket.address();
        this.port = addr.port;
        this.state.log('VOICE', `UDP voice sink listening on ${host}:${this.port}`);
        resolve(this.port);
      });
    });
  }

  public getPort(): number {
    return this.port;
  }

  public registerSsrc(
    ssrc: number,
    callbacks: {
      onDiscovered?: (address: string, port: number) => void;
      onPacket?: () => void;
    }
  ): void {
    this.sessionsBySsrc.set(ssrc, {
      ssrc,
      secretKey: null,
      encryptionMode: null,
      onDiscovered: callbacks.onDiscovered,
      onPacket: callbacks.onPacket,
    });
  }

  public setEncryption(ssrc: number, encryptionMode: string, secretKey: Buffer): void {
    const session = this.sessionsBySsrc.get(ssrc);
    if (!session) {
      return;
    }
    session.encryptionMode = encryptionMode;
    session.secretKey = secretKey;
  }

  public unregisterSsrc(ssrc: number): void {
    this.sessionsBySsrc.delete(ssrc);
  }

  public reset(): void {
    this.sessionsBySsrc.clear();
  }

  public async close(): Promise<void> {
    this.sessionsBySsrc.clear();
    await new Promise<void>((resolve) => {
      try {
        this.socket.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }

  private handleMessage(msg: Buffer, rinfo: dgram.RemoteInfo): void {
    // 1. UDP IP Discovery packet (74 bytes, type=1, length=70)
    if (msg.length === 74 && msg.readUInt16BE(0) === 1 && msg.readUInt16BE(2) === 70) {
      const ssrc = msg.readUInt32BE(4);
      if (this.state.udpFaults.dropDiscovery) {
        this.state.log('FAULT', 'Dropping UDP IP discovery packet', { ssrc });
        return;
      }

      const response = Buffer.alloc(74);
      response.writeUInt16BE(2, 0); // Response type
      response.writeUInt16BE(70, 2); // Length
      response.writeUInt32BE(ssrc, 4);
      const ipBytes = Buffer.from(rinfo.address, 'utf8');
      ipBytes.copy(response, 8, 0, Math.min(ipBytes.length, 63));
      response.writeUInt16BE(rinfo.port, 72);

      const session = this.sessionsBySsrc.get(ssrc);
      session?.onDiscovered?.(rinfo.address, rinfo.port);

      const delayMs = this.state.udpFaults.latencyMs;
      if (delayMs > 0) {
        setTimeout(() => {
          this.socket.send(response, rinfo.port, rinfo.address);
        }, delayMs);
      } else {
        this.socket.send(response, rinfo.port, rinfo.address);
      }
      this.state.log('VOICE', 'Answered UDP IP discovery', {
        ssrc,
        address: rinfo.address,
        port: rinfo.port,
      });
      return;
    }

    // 2. Keepalive packets (<= 8 bytes)
    if (msg.length <= 8) {
      return;
    }

    // 3. RTP Opus audio packet
    if (msg.length <= 12 + AUTH_TAG_LENGTH + NONCE_PADDING_LENGTH) {
      return;
    }
    const rtpVersion = msg[0] >> 6;
    const payloadType = msg[1] & 0x7f;
    if (rtpVersion !== 2 || payloadType !== RTP_OPUS_PAYLOAD_TYPE) {
      return;
    }

    if (this.state.udpFaults.dropPacketsPercent > 0) {
      if (Math.random() * 100 < this.state.udpFaults.dropPacketsPercent) {
        this.analyzer.recordDroppedPacket();
        return;
      }
    }

    const seq = msg.readUInt16BE(2);
    const ssrc = msg.readUInt32BE(8);
    const session = this.sessionsBySsrc.get(ssrc);
    if (!session?.secretKey || session.encryptionMode !== 'aead_aes256_gcm_rtpsize') {
      return;
    }

    try {
      const opusPayload = decryptAeadAes256GcmRtpSize(msg, session.secretKey);
      this.analyzer.recordPacket(seq, opusPayload, msg.length);
      session.onPacket?.();
    } catch {
      this.analyzer.recordDecryptError();
    }
  }
}

export function decryptAeadAes256GcmRtpSize(packet: Buffer, secretKey: Buffer): Buffer {
  const nonce = Buffer.alloc(12);
  packet.copy(nonce, 0, packet.length - NONCE_PADDING_LENGTH);

  let headerSize = 12;
  const hasExtension = ((packet[0] >> 4) & 1) === 1;
  if (hasExtension) {
    headerSize += 4;
  }

  const header = packet.subarray(0, headerSize);
  const encrypted = packet.subarray(headerSize, packet.length - AUTH_TAG_LENGTH - NONCE_PADDING_LENGTH);
  const authTag = packet.subarray(
    packet.length - AUTH_TAG_LENGTH - NONCE_PADDING_LENGTH,
    packet.length - NONCE_PADDING_LENGTH
  );

  const decipher = crypto.createDecipheriv('aes-256-gcm', secretKey, nonce);
  decipher.setAAD(header);
  decipher.setAuthTag(authTag);
  let plaintext = Buffer.concat([decipher.update(encrypted), decipher.final()]);

  if (packet.subarray(12, 14).equals(HEADER_EXTENSION_MAGIC)) {
    const extWordCount = packet.subarray(14, 16).readUInt16BE(0);
    plaintext = plaintext.subarray(4 * extWordCount);
  }

  return plaintext;
}
