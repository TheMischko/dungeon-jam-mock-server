import crypto from 'node:crypto';
import https from 'node:https';
import { WebSocketServer, WebSocket } from 'ws';
import type { TlsMaterials } from './certs';
import type { VoiceServerAllocation } from './gateway';
import { MockState } from './state';
import type { VoiceConnectionSnapshot } from './types';
import { VoiceUdpServer } from './voice-udp';

interface VoicePayload {
  op: number;
  d?: unknown;
}

interface ActiveVoiceClient {
  socket: WebSocket | null;
  token: string;
  snapshot: VoiceConnectionSnapshot;
  resumable: boolean;
}

export class MockVoiceGatewayServer {
  private readonly server: https.Server;
  private readonly wss: WebSocketServer;
  private readonly allocations = new Map<string, VoiceServerAllocation>();
  private readonly clients = new Map<string, ActiveVoiceClient>();
  private readonly socketToClient = new Map<WebSocket, ActiveVoiceClient>();
  private nextSsrc = 1000;
  private port = 0;

  constructor(
    private readonly state: MockState,
    private readonly tls: TlsMaterials,
    private readonly udp: VoiceUdpServer,
    private readonly heartbeatIntervalMs: number
  ) {
    this.server = https.createServer({
      key: tls.keyPem,
      cert: tls.certPem,
    });
    this.wss = new WebSocketServer({ server: this.server });
    this.wss.on('connection', (socket) => this.handleConnection(socket));
  }

  public async start(host = '127.0.0.1', port = 0): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, host, () => {
        this.server.off('error', reject);
        const addr = this.server.address();
        this.port = typeof addr === 'object' && addr ? addr.port : port;
        this.state.log('VOICE', `Voice WSS gateway listening on wss://${host}:${this.port}`);
        resolve(this.port);
      });
    });
  }

  public getPort(): number {
    return this.port;
  }

  public getEndpoint(host = '127.0.0.1'): string {
    return `${host}:${this.port}`;
  }

  public registerAllocation(allocation: VoiceServerAllocation): void {
    const key = this.allocationKey(allocation.guildId, allocation.sessionId);
    this.allocations.set(key, allocation);
  }

  public handleVoiceLeave(guildId: string, sessionId: string): void {
    const key = this.allocationKey(guildId, sessionId);
    this.allocations.delete(key);
    const client = this.clients.get(key);
    if (client) {
      this.udp.unregisterSsrc(client.snapshot.ssrc);
      if (client.socket && client.socket.readyState === WebSocket.OPEN) {
        client.socket.close(4014, 'Disconnected from voice channel');
      }
      client.snapshot.status = 'closed';
      this.clients.delete(key);
      this.state.voiceConnections.delete(key);
      this.state.emitState();
    }
  }

  public disconnectVoice(params: { guildId?: string; code?: number; reason?: string }): number {
    const code = params.code ?? 4006;
    const reason = params.reason ?? 'Mock forced voice disconnect';
    const resumable = code < 4000 || code === 4015;
    let count = 0;
    for (const [key, client] of this.clients.entries()) {
      if (params.guildId && client.snapshot.guildId !== params.guildId) {
        continue;
      }
      if (!client.socket || client.socket.readyState !== WebSocket.OPEN) {
        continue;
      }
      client.resumable = resumable;
      client.snapshot.status = resumable ? 'resuming' : 'closed';
      this.state.log('FAULT', 'Forcing Voice WSS disconnect', {
        guildId: client.snapshot.guildId,
        code,
        reason,
        resumable,
      });
      if (code === 1006) {
        client.socket.terminate();
      } else {
        client.socket.close(code, reason);
      }
      if (!resumable) {
        this.udp.unregisterSsrc(client.snapshot.ssrc);
        this.clients.delete(key);
        this.state.voiceConnections.delete(key);
      }
      count++;
    }
    this.state.emitState();
    return count;
  }

  public reset(): void {
    for (const ws of this.wss.clients) {
      try {
        ws.terminate();
      } catch {
        // Ignore cleanup errors
      }
    }
    this.allocations.clear();
    this.clients.clear();
    this.socketToClient.clear();
    this.state.voiceConnections.clear();
    this.udp.reset();
    this.state.emitState();
  }

  public async close(): Promise<void> {
    this.reset();
    await new Promise<void>((resolve) => {
      this.wss.close(() => {
        this.server.close(() => resolve());
      });
    });
  }

  private handleConnection(socket: WebSocket): void {
    this.state.log('VOICE', 'Voice WSS client connected');
    this.send(socket, {
      op: 8, // Hello
      d: { heartbeat_interval: this.heartbeatIntervalMs },
    });

    socket.on('message', (raw, isBinary) => {
      if (isBinary) {
        return;
      }
      let payload: VoicePayload;
      try {
        payload = JSON.parse(String(raw)) as VoicePayload;
      } catch {
        return;
      }
      this.handlePayload(socket, payload);
    });

    socket.on('close', (code, reason) => {
      const client = this.socketToClient.get(socket);
      this.socketToClient.delete(socket);
      if (client) {
        client.socket = null;
        if (!client.resumable) {
          client.snapshot.status = 'closed';
        }
        this.state.log('VOICE', `Voice WSS closed (${code})`, {
          guildId: client.snapshot.guildId,
          reason: reason.toString(),
        });
        this.state.emitState();
      }
    });

    socket.on('error', (err) => {
      this.state.log('VOICE', `Voice WSS socket error: ${err.message}`);
    });
  }

  private handlePayload(socket: WebSocket, payload: VoicePayload): void {
    switch (payload.op) {
      case 0: {
        // Identify
        this.handleIdentify(socket, (payload.d ?? {}) as Record<string, unknown>);
        break;
      }
      case 1: {
        // Select Protocol
        const client = this.socketToClient.get(socket);
        if (client) {
          this.handleSelectProtocol(client, (payload.d ?? {}) as Record<string, unknown>);
        }
        break;
      }
      case 3: {
        // Heartbeat
        const client = this.socketToClient.get(socket);
        if (client) {
          client.snapshot.lastHeartbeatAt = new Date().toISOString();
        }
        const nonce =
          payload.d && typeof payload.d === 'object' && 't' in payload.d
            ? (payload.d as { t: unknown }).t
            : payload.d;
        this.send(socket, { op: 6, d: { t: nonce } }); // Heartbeat ACK
        break;
      }
      case 5: {
        // Speaking
        const client = this.socketToClient.get(socket);
        if (client) {
          const data = (payload.d ?? {}) as Record<string, unknown>;
          const speaking = Boolean(data.speaking);
          client.snapshot.speaking = speaking;
          client.snapshot.lastSpeakingAt = new Date().toISOString();
          this.state.log('VOICE', `Speaking state -> ${speaking}`, {
            guildId: client.snapshot.guildId,
            ssrc: client.snapshot.ssrc,
          });
          this.state.emitState();
        }
        break;
      }
      case 7: {
        // Resume
        this.handleResume(socket, (payload.d ?? {}) as Record<string, unknown>);
        break;
      }
      default: {
        this.state.log('VOICE', `Unhandled voice opcode ${payload.op}`);
      }
    }
  }

  private handleIdentify(socket: WebSocket, data: Record<string, unknown>): void {
    const guildId = typeof data.server_id === 'string' ? data.server_id : '';
    const userId = typeof data.user_id === 'string' ? data.user_id : '';
    const sessionId = typeof data.session_id === 'string' ? data.session_id : '';
    const token = typeof data.token === 'string' ? data.token : '';
    const key = this.allocationKey(guildId, sessionId);
    const allocation = this.allocations.get(key);

    if (!allocation || allocation.token !== token) {
      this.state.log('VOICE', 'Rejected Voice Identify (invalid token/session)', { guildId, sessionId });
      socket.close(4006, 'Session is no longer valid.');
      return;
    }

    const ssrc = this.nextSsrc++;
    const gwSession = this.state.sessions.get(sessionId);
    const channelId = gwSession?.voiceStates[guildId]?.channelId ?? null;

    const snapshot: VoiceConnectionSnapshot = {
      guildId,
      channelId,
      userId,
      sessionId,
      endpoint: allocation.endpoint,
      ssrc,
      status: 'handshaking',
      speaking: false,
      encryptionMode: null,
      udpAddress: null,
      udpPort: null,
      connectedAt: new Date().toISOString(),
      lastHeartbeatAt: null,
      lastSpeakingAt: null,
    };

    const client: ActiveVoiceClient = {
      socket,
      token,
      snapshot,
      resumable: true,
    };

    this.clients.set(key, client);
    this.socketToClient.set(socket, client);
    this.state.voiceConnections.set(key, snapshot);

    this.udp.registerSsrc(ssrc, {
      onDiscovered: (address, port) => {
        snapshot.udpAddress = address;
        snapshot.udpPort = port;
        this.state.emitState();
      },
      onPacket: () => {
        snapshot.lastSpeakingAt = new Date().toISOString();
      },
    });

    this.send(socket, {
      op: 2, // Ready
      d: {
        ssrc,
        ip: '127.0.0.1',
        port: this.udp.getPort(),
        modes: ['aead_aes256_gcm_rtpsize'],
      },
    });

    this.state.log('VOICE', 'Voice Identify accepted; sent Ready', {
      guildId,
      ssrc,
      udpPort: this.udp.getPort(),
    });
    this.state.emitState();
  }

  private handleSelectProtocol(client: ActiveVoiceClient, data: Record<string, unknown>): void {
    const protocolData = (data.data ?? {}) as Record<string, unknown>;
    const mode = typeof protocolData.mode === 'string' ? protocolData.mode : 'aead_aes256_gcm_rtpsize';
    if (mode !== 'aead_aes256_gcm_rtpsize') {
      this.state.log('VOICE', `Unsupported encryption mode requested: ${mode}`);
      client.socket?.close(4016, 'Unknown encryption mode.');
      return;
    }

    const secretKey = crypto.randomBytes(32);
    client.snapshot.encryptionMode = mode;
    client.snapshot.status = 'ready';
    this.udp.setEncryption(client.snapshot.ssrc, mode, secretKey);

    if (client.socket) {
      this.send(client.socket, {
        op: 4, // Session Description
        d: {
          mode,
          secret_key: Array.from(secretKey),
          dave_protocol_version: 0,
        },
      });
    }

    this.state.log('VOICE', 'Voice SessionDescription sent (DAVE disabled)', {
      guildId: client.snapshot.guildId,
      ssrc: client.snapshot.ssrc,
      mode,
    });
    this.state.emitState();
  }

  private handleResume(socket: WebSocket, data: Record<string, unknown>): void {
    const guildId = typeof data.server_id === 'string' ? data.server_id : '';
    const sessionId = typeof data.session_id === 'string' ? data.session_id : '';
    const token = typeof data.token === 'string' ? data.token : '';
    const key = this.allocationKey(guildId, sessionId);
    const client = this.clients.get(key);

    if (!client || !client.resumable || client.token !== token) {
      this.state.log('VOICE', 'Rejected Voice Resume', { guildId, sessionId });
      socket.close(4006, 'Session is no longer valid.');
      return;
    }

    client.socket = socket;
    client.snapshot.status = 'ready';
    this.socketToClient.set(socket, client);
    this.send(socket, { op: 9, d: null }); // Resumed
    this.state.log('VOICE', 'Resumed Voice WSS session', { guildId, sessionId });
    this.state.emitState();
  }

  private allocationKey(guildId: string, sessionId: string): string {
    return `${guildId}:${sessionId}`;
  }

  private send(socket: WebSocket, payload: VoicePayload): void {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(payload));
    }
  }
}
