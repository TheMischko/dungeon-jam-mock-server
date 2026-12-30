import crypto from 'node:crypto';
import type http from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import {
  MockState,
  redactToken,
  serializeDiscordChannel,
  serializeDiscordUser,
  serializeFullGuild,
} from './state';
import type { GatewaySessionSnapshot, MockBotUser, MockChannelFixture, MockGuildFixture } from './types';

interface GatewayPayload {
  op: number;
  d?: unknown;
  s?: number | null;
  t?: string | null;
}

const DEFAULT_SESSION_EXPIRY_MS = 60_000;

interface InternalSession {
  snapshot: GatewaySessionSnapshot;
  rawToken: string;
  user: MockBotUser;
  socket: WebSocket | null;
  resumable: boolean;
  expiryTimer: NodeJS.Timeout | null;
}

export interface VoiceServerAllocation {
  token: string;
  guildId: string;
  userId: string;
  sessionId: string;
  endpoint: string;
}

export interface MockGatewayOptions {
  heartbeatIntervalMs: number;
  sessionExpiryMs?: number;
  getGatewayUrl: () => string;
  getVoiceEndpoint: () => string;
  onVoiceAllocation: (allocation: VoiceServerAllocation) => void;
  onVoiceLeave: (guildId: string, sessionId: string) => void;
}

export class MockGatewayServer {
  private readonly wss: WebSocketServer;
  private readonly liveSessions = new Map<string, InternalSession>();
  private readonly socketToSession = new Map<WebSocket, InternalSession>();
  private rejectNextIdentify: { code: number; reason: string } | null = null;

  constructor(
    private readonly state: MockState,
    private readonly options: MockGatewayOptions
  ) {
    this.wss = new WebSocketServer({ noServer: true });
    this.wss.on('connection', (socket) => this.handleConnection(socket));
  }

  public handleUpgrade(req: http.IncomingMessage, socket: import('node:stream').Duplex, head: Buffer): void {
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.wss.emit('connection', ws, req);
    });
  }

  public disconnectSession(params: {
    sessionId?: string;
    token?: string;
    code?: number;
    reason?: string;
    rejectNextIdentify?: boolean;
  }): number {
    const code = params.code ?? 1006;
    const reason = params.reason ?? 'Mock forced disconnect';
    const resumable = code < 4000 || code === 4000 || code === 4001 || code === 4002 || code === 4003 || code === 4005 || code === 4007 || code === 4008 || code === 4009;

    if (params.rejectNextIdentify) {
      this.rejectNextIdentify = { code: 4004, reason: 'Authentication failed.' };
    }

    let count = 0;
    for (const session of this.liveSessions.values()) {
      if (params.sessionId && session.snapshot.sessionId !== params.sessionId) {
        continue;
      }
      if (params.token && session.rawToken !== params.token) {
        continue;
      }
      if (!session.socket || session.socket.readyState !== WebSocket.OPEN) {
        continue;
      }
      session.resumable = resumable;
      session.snapshot.status = resumable ? 'resuming' : 'disconnected';
      this.state.log('FAULT', 'Forcing Gateway disconnect', {
        sessionId: session.snapshot.sessionId,
        code,
        reason,
        resumable,
      });
      if (code === 1006) {
        session.socket.terminate();
      } else {
        session.socket.close(code, reason);
      }
      count++;
    }
    this.state.emitState();
    return count;
  }

  public setHeartbeatStall(sessionId: string | undefined, stalled: boolean): number {
    let count = 0;
    for (const session of this.liveSessions.values()) {
      if (sessionId && session.snapshot.sessionId !== sessionId) {
        continue;
      }
      session.snapshot.stallHeartbeats = stalled;
      this.state.log('FAULT', 'Updated Gateway heartbeat stall', {
        sessionId: session.snapshot.sessionId,
        stalled,
      });
      count++;
    }
    this.state.emitState();
    return count;
  }

  public kickFromVoice(guildId: string, sessionId?: string): number {
    let count = 0;
    for (const session of this.liveSessions.values()) {
      if (sessionId && session.snapshot.sessionId !== sessionId) {
        continue;
      }
      if (!session.snapshot.voiceStates[guildId]?.channelId) {
        continue;
      }
      session.snapshot.voiceStates[guildId] = {
        channelId: null,
        selfMute: false,
        selfDeaf: false,
      };
      this.dispatch(session, 'VOICE_STATE_UPDATE', {
        guild_id: guildId,
        channel_id: null,
        user_id: session.user.id,
        session_id: session.snapshot.sessionId,
        deaf: false,
        mute: false,
        self_deaf: false,
        self_mute: false,
        self_video: false,
        suppress: false,
        request_to_speak_timestamp: null,
      });
      this.options.onVoiceLeave(guildId, session.snapshot.sessionId);
      this.state.log('FAULT', 'Kicked bot from voice channel', {
        sessionId: session.snapshot.sessionId,
        guildId,
      });
      count++;
    }
    this.state.emitState();
    return count;
  }

  public moveVoiceServer(guildId: string, sessionId?: string, endpointOverride?: string): number {
    let count = 0;
    const endpoint = endpointOverride ?? this.options.getVoiceEndpoint();
    for (const session of this.liveSessions.values()) {
      if (sessionId && session.snapshot.sessionId !== sessionId) {
        continue;
      }
      if (!session.snapshot.voiceStates[guildId]?.channelId) {
        continue;
      }
      const token = crypto.randomBytes(16).toString('hex');
      this.options.onVoiceAllocation({
        token,
        guildId,
        userId: session.user.id,
        sessionId: session.snapshot.sessionId,
        endpoint,
      });
      this.dispatch(session, 'VOICE_SERVER_UPDATE', {
        token,
        guild_id: guildId,
        endpoint,
      });
      this.state.log('FAULT', 'Triggered VOICE_SERVER_UPDATE move', {
        sessionId: session.snapshot.sessionId,
        guildId,
        endpoint,
      });
      count++;
    }
    return count;
  }

  public broadcastGuildCreate(guild: MockGuildFixture): void {
    for (const session of this.liveSessions.values()) {
      if (session.socket?.readyState === WebSocket.OPEN) {
        this.dispatch(session, 'GUILD_CREATE', serializeFullGuild(guild, session.user, []));
      }
    }
  }

  public broadcastGuildDelete(guildId: string): void {
    for (const session of this.liveSessions.values()) {
      if (session.socket?.readyState === WebSocket.OPEN) {
        this.dispatch(session, 'GUILD_DELETE', { id: guildId, unavailable: false });
      }
    }
  }

  public broadcastChannelCreate(guildId: string, channel: MockChannelFixture): void {
    for (const session of this.liveSessions.values()) {
      if (session.socket?.readyState === WebSocket.OPEN) {
        this.dispatch(session, 'CHANNEL_CREATE', serializeDiscordChannel(guildId, channel));
      }
    }
  }

  public broadcastChannelDelete(guildId: string, channelId: string): void {
    for (const session of this.liveSessions.values()) {
      if (session.socket?.readyState === WebSocket.OPEN) {
        this.dispatch(session, 'CHANNEL_DELETE', { id: channelId, guild_id: guildId, type: 2 });
      }
    }
  }

  public removeSession(sessionId: string): boolean {
    const session = this.liveSessions.get(sessionId);
    if (!session) {
      return false;
    }
    if (session.expiryTimer) {
      clearTimeout(session.expiryTimer);
      session.expiryTimer = null;
    }
    if (session.socket && session.socket.readyState === WebSocket.OPEN) {
      session.resumable = false;
      session.socket.close(1000, 'Dismissed from mock server');
    }
    for (const guildId of Object.keys(session.snapshot.voiceStates)) {
      this.options.onVoiceLeave(guildId, sessionId);
    }
    this.liveSessions.delete(sessionId);
    this.state.sessions.delete(sessionId);
    this.state.log('SYSTEM', 'Removed gateway session', { sessionId });
    this.state.emitState();
    return true;
  }

  public reset(): void {
    this.rejectNextIdentify = null;
    for (const session of this.liveSessions.values()) {
      if (session.expiryTimer) {
        clearTimeout(session.expiryTimer);
        session.expiryTimer = null;
      }
    }
    for (const ws of this.wss.clients) {
      try {
        ws.terminate();
      } catch {
        // Ignore close errors during reset
      }
    }
    this.liveSessions.clear();
    this.socketToSession.clear();
    this.state.sessions.clear();
    this.state.emitState();
  }

  public async close(): Promise<void> {
    this.reset();
    await new Promise<void>((resolve) => {
      this.wss.close(() => resolve());
    });
  }

  private handleConnection(socket: WebSocket): void {
    this.state.log('GW', 'Gateway WebSocket connected');
    this.send(socket, {
      op: 10, // Hello
      d: { heartbeat_interval: this.options.heartbeatIntervalMs },
    });

    socket.on('message', (raw) => {
      let payload: GatewayPayload;
      try {
        payload = JSON.parse(String(raw)) as GatewayPayload;
      } catch {
        this.state.log('GW', 'Received invalid JSON on gateway');
        return;
      }
      this.handlePayload(socket, payload);
    });

    socket.on('close', (code, reason) => {
      const session = this.socketToSession.get(socket);
      this.socketToSession.delete(socket);
      if (session) {
        session.socket = null;
        const isCleanClose = code === 1000 || code === 1001;
        this.state.log('GW', `Gateway closed (${code})`, {
          sessionId: session.snapshot.sessionId,
          reason: reason.toString(),
          clean: isCleanClose,
        });

        if (isCleanClose && session.resumable) {
          // App closed or restarted cleanly — remove session and any attached voice state right away.
          this.removeSession(session.snapshot.sessionId);
          return;
        }

        if (session.snapshot.status === 'connected') {
          session.snapshot.status = session.resumable ? 'resuming' : 'disconnected';
        }
        this.scheduleSessionExpiry(session);
        this.state.emitState();
      } else {
        this.state.log('GW', `Unauthenticated gateway closed (${code})`);
      }
    });

    socket.on('error', (err) => {
      this.state.log('GW', `Gateway socket error: ${err.message}`);
    });
  }

  private handlePayload(socket: WebSocket, payload: GatewayPayload): void {
    switch (payload.op) {
      case 1: {
        // Heartbeat
        const session = this.socketToSession.get(socket);
        if (session) {
          session.snapshot.lastHeartbeatAt = new Date().toISOString();
          if (session.snapshot.stallHeartbeats) {
            this.state.log('FAULT', 'Dropping Gateway Heartbeat ACK', {
              sessionId: session.snapshot.sessionId,
            });
            return;
          }
        }
        this.send(socket, { op: 11 }); // Heartbeat ACK
        break;
      }

      case 2: {
        // Identify
        this.handleIdentify(socket, (payload.d ?? {}) as Record<string, unknown>);
        break;
      }

      case 6: {
        // Resume
        this.handleResume(socket, (payload.d ?? {}) as Record<string, unknown>);
        break;
      }

      case 4: {
        // Voice State Update
        const session = this.socketToSession.get(socket);
        if (!session) {
          return;
        }
        this.handleVoiceStateUpdate(session, (payload.d ?? {}) as Record<string, unknown>);
        break;
      }

      case 3: {
        // Presence Update (accepted silently)
        break;
      }

      default: {
        this.state.log('GW', `Unhandled opcode ${payload.op}`);
      }
    }
  }

  private handleIdentify(socket: WebSocket, data: Record<string, unknown>): void {
    if (this.rejectNextIdentify) {
      const rejection = this.rejectNextIdentify;
      this.rejectNextIdentify = null;
      this.state.log('FAULT', 'Rejecting Identify due to armed fault', rejection);
      socket.close(rejection.code, rejection.reason);
      return;
    }

    const token = typeof data.token === 'string' ? data.token : '';
    const resolved = this.state.resolveToken(token);
    if (!resolved || !resolved.valid) {
      this.state.log('GW', 'Rejected Identify with 4004', { token: redactToken(token) });
      socket.close(4004, 'Authentication failed.');
      return;
    }

    // Drop any stale non-connected session for the same token (e.g. after app restart).
    for (const [existingId, existing] of this.liveSessions.entries()) {
      if (existing.rawToken === token && !existing.socket && existing.snapshot.status !== 'connected') {
        if (existing.expiryTimer) {
          clearTimeout(existing.expiryTimer);
          existing.expiryTimer = null;
        }
        for (const guildId of Object.keys(existing.snapshot.voiceStates)) {
          this.options.onVoiceLeave(guildId, existingId);
        }
        this.liveSessions.delete(existingId);
        this.state.sessions.delete(existingId);
      }
    }

    const sessionId = crypto.randomBytes(16).toString('hex');
    const snapshot: GatewaySessionSnapshot = {
      sessionId,
      tokenPreview: redactToken(token),
      userId: resolved.user.id,
      username: resolved.user.username,
      status: 'connected',
      sequence: 0,
      connectedAt: new Date().toISOString(),
      lastHeartbeatAt: null,
      expiresAt: null,
      stallHeartbeats: false,
      voiceStates: {},
    };

    const session: InternalSession = {
      snapshot,
      rawToken: token,
      user: resolved.user,
      socket,
      resumable: true,
      expiryTimer: null,
    };

    this.liveSessions.set(sessionId, session);
    this.socketToSession.set(socket, session);
    this.state.sessions.set(sessionId, snapshot);

    const guilds = Array.from(this.state.guilds.values());
    this.dispatch(session, 'READY', {
      v: 10,
      user: serializeDiscordUser(resolved.user),
      guilds: guilds.map((g) => ({ id: g.id, unavailable: true })),
      session_id: sessionId,
      resume_gateway_url: this.options.getGatewayUrl(),
      shard: [0, 1],
      application: { id: resolved.user.id, flags: 0 },
    });

    for (const guild of guilds) {
      this.dispatch(session, 'GUILD_CREATE', serializeFullGuild(guild, resolved.user, []));
    }

    this.state.log('GW', 'Identified bot session', {
      sessionId,
      user: resolved.user.username,
      guilds: guilds.length,
    });
    this.state.emitState();
  }

  private handleResume(socket: WebSocket, data: Record<string, unknown>): void {
    const token = typeof data.token === 'string' ? data.token : '';
    const sessionId = typeof data.session_id === 'string' ? data.session_id : '';
    const session = this.liveSessions.get(sessionId);

    if (!session || !session.resumable || session.rawToken !== token) {
      this.state.log('GW', 'Rejected Resume; sending Invalid Session', { sessionId });
      this.send(socket, { op: 9, d: false });
      return;
    }

    if (session.expiryTimer) {
      clearTimeout(session.expiryTimer);
      session.expiryTimer = null;
    }
    session.socket = socket;
    session.snapshot.status = 'connected';
    session.snapshot.expiresAt = null;
    this.socketToSession.set(socket, session);
    this.dispatch(session, 'RESUMED', null);
    this.state.log('GW', 'Resumed session', { sessionId });
    this.state.emitState();
  }

  private scheduleSessionExpiry(session: InternalSession): void {
    if (session.expiryTimer) {
      clearTimeout(session.expiryTimer);
    }
    const expiryMs = this.options.sessionExpiryMs ?? DEFAULT_SESSION_EXPIRY_MS;
    session.snapshot.expiresAt = new Date(Date.now() + expiryMs).toISOString();
    session.expiryTimer = setTimeout(() => {
      session.expiryTimer = null;
      const id = session.snapshot.sessionId;
      if (session.socket) {
        return;
      }
      for (const guildId of Object.keys(session.snapshot.voiceStates)) {
        this.options.onVoiceLeave(guildId, id);
      }
      this.liveSessions.delete(id);
      this.state.sessions.delete(id);
      this.state.log('GW', 'Expired stale gateway session', { sessionId: id });
      this.state.emitState();
    }, expiryMs);
    session.expiryTimer.unref?.();
  }

  private handleVoiceStateUpdate(session: InternalSession, data: Record<string, unknown>): void {
    const guildId = typeof data.guild_id === 'string' ? data.guild_id : '';
    const channelId = typeof data.channel_id === 'string' ? data.channel_id : null;
    const selfMute = Boolean(data.self_mute);
    const selfDeaf = Boolean(data.self_deaf);

    if (!guildId) {
      return;
    }

    session.snapshot.voiceStates[guildId] = {
      channelId,
      selfMute,
      selfDeaf,
    };

    this.dispatch(session, 'VOICE_STATE_UPDATE', {
      guild_id: guildId,
      channel_id: channelId,
      user_id: session.user.id,
      session_id: session.snapshot.sessionId,
      deaf: false,
      mute: false,
      self_deaf: selfDeaf,
      self_mute: selfMute,
      self_video: false,
      suppress: false,
      request_to_speak_timestamp: null,
    });

    if (!channelId) {
      this.options.onVoiceLeave(guildId, session.snapshot.sessionId);
      this.state.log('GW', 'Bot left voice channel', {
        sessionId: session.snapshot.sessionId,
        guildId,
      });
      this.state.emitState();
      return;
    }

    const token = crypto.randomBytes(16).toString('hex');
    const endpoint = this.options.getVoiceEndpoint();
    this.options.onVoiceAllocation({
      token,
      guildId,
      userId: session.user.id,
      sessionId: session.snapshot.sessionId,
      endpoint,
    });

    this.dispatch(session, 'VOICE_SERVER_UPDATE', {
      token,
      guild_id: guildId,
      endpoint,
    });

    this.state.log('GW', 'Bot joining voice channel', {
      sessionId: session.snapshot.sessionId,
      guildId,
      channelId,
      endpoint,
    });
    this.state.emitState();
  }

  private dispatch(session: InternalSession, eventName: string, data: unknown): void {
    if (!session.socket || session.socket.readyState !== WebSocket.OPEN) {
      return;
    }
    session.snapshot.sequence += 1;
    this.send(session.socket, {
      op: 0,
      t: eventName,
      s: session.snapshot.sequence,
      d: data,
    });
  }

  private send(socket: WebSocket, payload: GatewayPayload): void {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(payload));
    }
  }
}
