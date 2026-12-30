import express, { Request, Response, NextFunction, Router } from 'express';
import {
  MockState,
  redactToken,
  serializeDiscordChannel,
  serializeDiscordUser,
  serializeFullGuild,
  serializePartialGuild,
} from './state';
import type { MockBotUser } from './types';

interface AuthedRequest extends Request {
  mockBotUser?: MockBotUser;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createDiscordRestRouter(
  state: MockState,
  getGatewayUrl: () => string
): Router {
  const router = Router();
  router.use(express.json());

  // Fault injection middleware runs before auth so 429/500/latency/drop faults can hit any route
  router.use(async (req: Request, res: Response, next: NextFunction) => {
    const start = Date.now();
    res.on('finish', () => {
      state.log('REST', `${req.method} ${req.originalUrl} -> ${res.statusCode} (${Date.now() - start}ms)`);
    });

    const fault = state.matchAndConsumeRestFault(req.method, req.path);
    if (!fault) {
      next();
      return;
    }

    state.log('FAULT', `Applying REST fault to ${req.method} ${req.path}`, {
      ruleId: fault.id,
      status: fault.status,
      latencyMs: fault.latencyMs,
      dropSocket: fault.dropSocket,
      retryAfterMs: fault.retryAfterMs,
    });

    if (fault.latencyMs && fault.latencyMs > 0) {
      await sleep(fault.latencyMs);
    }

    if (fault.dropSocket) {
      req.socket.destroy();
      return;
    }

    if (fault.status === 429) {
      const retryAfterSec = (fault.retryAfterMs ?? 1000) / 1000;
      res.setHeader('Retry-After', String(retryAfterSec));
      res.status(429).json({
        message: fault.message ?? 'You are being rate limited.',
        retry_after: retryAfterSec,
        global: false,
      });
      return;
    }

    res.status(fault.status).json({
      message: fault.message ?? `Injected mock REST error (${fault.status})`,
      code: 0,
    });
  });

  // Public gateway discovery (some clients call /gateway unauthenticated)
  router.get('/gateway', (_req: Request, res: Response) => {
    res.json({ url: getGatewayUrl() });
  });

  // Authentication middleware for bot endpoints
  router.use((req: AuthedRequest, res: Response, next: NextFunction) => {
    const auth = req.headers.authorization;
    if (!auth) {
      res.status(401).json({ message: '401: Unauthorized', code: 0 });
      return;
    }
    const resolved = state.resolveToken(auth);
    if (!resolved || !resolved.valid) {
      state.log('REST', 'Rejected unauthorized token', {
        token: redactToken(auth.replace(/^Bot\s+/i, '')),
        path: req.path,
      });
      res.status(401).json({ message: '401: Unauthorized', code: 0 });
      return;
    }
    req.mockBotUser = resolved.user;
    next();
  });

  router.get('/gateway/bot', (_req: AuthedRequest, res: Response) => {
    res.json({
      url: getGatewayUrl(),
      shards: 1,
      session_start_limit: {
        total: 1000,
        remaining: 1000,
        reset_after: 14_400_000,
        max_concurrency: 1,
      },
    });
  });

  router.get('/users/@me', (req: AuthedRequest, res: Response) => {
    res.json(serializeDiscordUser(req.mockBotUser!));
  });

  router.get('/users/@me/guilds', (_req: AuthedRequest, res: Response) => {
    const guilds = Array.from(state.guilds.values()).map(serializePartialGuild);
    res.json(guilds);
  });

  router.get('/guilds/:guildId', (req: AuthedRequest, res: Response) => {
    const guildId = String(req.params.guildId);
    const guild = state.guilds.get(guildId);
    if (!guild) {
      res.status(404).json({ message: 'Unknown Guild', code: 10004 });
      return;
    }
    const voiceStates = collectGuildVoiceStates(state, guildId);
    res.json(serializeFullGuild(guild, req.mockBotUser!, voiceStates));
  });

  router.get('/guilds/:guildId/channels', (req: AuthedRequest, res: Response) => {
    const guildId = String(req.params.guildId);
    const guild = state.guilds.get(guildId);
    if (!guild) {
      res.status(404).json({ message: 'Unknown Guild', code: 10004 });
      return;
    }
    res.json(guild.channels.map((c) => serializeDiscordChannel(guild.id, c)));
  });

  router.get('/channels/:channelId', (req: AuthedRequest, res: Response) => {
    const channelId = String(req.params.channelId);
    const found = state.findChannel(channelId);
    if (!found) {
      res.status(404).json({ message: 'Unknown Channel', code: 10003 });
      return;
    }
    res.json(serializeDiscordChannel(found.guild.id, found.channel));
  });

  router.use((req: AuthedRequest, res: Response) => {
    state.log('REST', `Unhandled route: ${req.method} ${req.originalUrl}`);
    res.status(404).json({ message: 'Unknown Mock Route', code: 0 });
  });

  return router;
}

function collectGuildVoiceStates(
  state: MockState,
  guildId: string
): Array<Record<string, unknown>> {
  const result: Array<Record<string, unknown>> = [];
  for (const session of state.sessions.values()) {
    const vs = session.voiceStates[guildId];
    if (vs?.channelId) {
      result.push({
        guild_id: guildId,
        channel_id: vs.channelId,
        user_id: session.userId,
        session_id: session.sessionId,
        deaf: false,
        mute: false,
        self_deaf: vs.selfDeaf,
        self_mute: vs.selfMute,
        self_video: false,
        suppress: false,
        request_to_speak_timestamp: null,
      });
    }
  }
  return result;
}
