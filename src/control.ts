import express, { Request, Response, Router } from 'express';
import { AudioAnalyzer } from './audio-analyzer';
import { MockGatewayServer } from './gateway';
import { MockState } from './state';
import type { MockChannelFixture, MockDiscordServerUrls, MockGuildFixture, MockLogEntry } from './types';
import { MockVoiceGatewayServer } from './voice-gateway';

export interface ControlRouterDeps {
  state: MockState;
  gateway: MockGatewayServer;
  voiceGateway: MockVoiceGatewayServer;
  analyzer: AudioAnalyzer;
  caCertPem: string;
  getUrls: () => MockDiscordServerUrls;
  resetAll: () => Promise<void>;
}

export function createControlRouter(deps: ControlRouterDeps): Router {
  const { state, gateway, voiceGateway, analyzer, caCertPem, getUrls, resetAll } = deps;
  const router = Router();
  router.use(express.json());

  router.get('/health', (_req: Request, res: Response) => {
    const urls = getUrls();
    res.json({ ok: true, ...urls });
  });

  router.get('/ca.pem', (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'application/x-pem-file');
    res.setHeader('Content-Disposition', 'attachment; filename="ca.pem"');
    res.send(caCertPem);
  });

  router.get('/state', (_req: Request, res: Response) => {
    res.json(state.getSnapshot());
  });

  router.get('/logs', (_req: Request, res: Response) => {
    res.json(state.logs);
  });

  router.get('/events', (req: Request, res: Response) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });

    const writeEvent = (event: string, data: unknown) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    writeEvent('init', {
      urls: getUrls(),
      state: state.getSnapshot(),
      logs: state.logs.slice(-150),
    });

    const onState = (snapshot: unknown) => writeEvent('state', snapshot);
    const onLog = (entry: MockLogEntry) => writeEvent('log', entry);

    state.on('state', onState);
    state.on('log', onLog);

    const audioInterval = setInterval(() => {
      writeEvent('audio', analyzer.getStats());
    }, 500);
    audioInterval.unref?.();

    req.on('close', () => {
      clearInterval(audioInterval);
      state.off('state', onState);
      state.off('log', onLog);
    });
  });

  router.post('/reset', async (_req: Request, res: Response) => {
    await resetAll();
    res.json({ ok: true, state: state.getSnapshot() });
  });

  router.delete('/sessions/:sessionId', (req: Request, res: Response) => {
    const deleted = gateway.removeSession(String(req.params.sessionId));
    res.json({ ok: deleted });
  });

  router.post('/fixtures/accept-any-token', (req: Request, res: Response) => {
    state.acceptAnyToken = Boolean(req.body?.acceptAnyToken);
    state.log('SYSTEM', `acceptAnyToken set to ${state.acceptAnyToken}`);
    state.emitState();
    res.json({ ok: true, acceptAnyToken: state.acceptAnyToken });
  });

  router.post('/fixtures/tokens', (req: Request, res: Response) => {
    const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
    if (!token) {
      res.status(400).json({ error: 'token is required' });
      return;
    }
    state.upsertToken({
      token,
      label: typeof req.body?.label === 'string' ? req.body.label : undefined,
      valid: req.body?.valid !== false,
      user: req.body?.user,
    });
    res.json({ ok: true, tokens: state.getSnapshot().tokens });
  });

  router.delete('/fixtures/tokens/:token', (req: Request, res: Response) => {
    const deleted = state.removeToken(decodeURIComponent(String(req.params.token)));
    res.json({ ok: deleted });
  });

  router.post('/fixtures/guilds', (req: Request, res: Response) => {
    const body = req.body as Partial<MockGuildFixture>;
    if (!body?.id || !body?.name) {
      res.status(400).json({ error: 'id and name are required' });
      return;
    }
    const guild: MockGuildFixture = {
      id: String(body.id),
      name: String(body.name),
      icon: body.icon ?? null,
      channels: Array.isArray(body.channels) ? body.channels : [],
    };
    state.upsertGuild(guild);
    gateway.broadcastGuildCreate(guild);
    res.json({ ok: true, guild });
  });

  router.delete('/fixtures/guilds/:guildId', (req: Request, res: Response) => {
    const guildId = String(req.params.guildId);
    const deleted = state.removeGuild(guildId);
    if (deleted) {
      gateway.broadcastGuildDelete(guildId);
    }
    res.json({ ok: deleted });
  });

  router.post('/fixtures/guilds/:guildId/channels', (req: Request, res: Response) => {
    const guildId = String(req.params.guildId);
    const body = req.body as Partial<MockChannelFixture>;
    if (!body?.name) {
      res.status(400).json({ error: 'name is required' });
      return;
    }
    const channel: MockChannelFixture = {
      id: body.id ? String(body.id) : `${Date.now()}${Math.floor(Math.random() * 1000).toString().padStart(3, '0')}`,
      name: String(body.name),
      type: body.type === 0 || body.type === 13 ? body.type : 2,
      position: body.position,
      bitrate: body.bitrate,
      userLimit: body.userLimit,
    };
    const guild = state.addChannel(guildId, channel);
    if (!guild) {
      res.status(404).json({ error: 'Guild not found' });
      return;
    }
    gateway.broadcastChannelCreate(guildId, channel);
    res.json({ ok: true, channel, guild });
  });

  router.delete('/fixtures/guilds/:guildId/channels/:channelId', (req: Request, res: Response) => {
    const guildId = String(req.params.guildId);
    const channelId = String(req.params.channelId);
    const guild = state.removeChannel(guildId, channelId);
    if (!guild) {
      res.status(404).json({ error: 'Guild not found' });
      return;
    }
    gateway.broadcastChannelDelete(guildId, channelId);
    res.json({ ok: true, guild });
  });

  router.post('/faults/rest', (req: Request, res: Response) => {
    const status = typeof req.body?.status === 'number' ? req.body.status : 500;
    const rule = state.addRestFault({
      method: typeof req.body?.method === 'string' ? req.body.method : undefined,
      pathPattern: typeof req.body?.pathPattern === 'string' ? req.body.pathPattern : undefined,
      status,
      message: typeof req.body?.message === 'string' ? req.body.message : undefined,
      retryAfterMs: typeof req.body?.retryAfterMs === 'number' ? req.body.retryAfterMs : undefined,
      latencyMs: typeof req.body?.latencyMs === 'number' ? req.body.latencyMs : undefined,
      dropSocket: Boolean(req.body?.dropSocket),
      remainingCalls:
        req.body?.times === null || req.body?.times === undefined
          ? null
          : Number(req.body.times),
    });
    res.json({ ok: true, rule });
  });

  router.delete('/faults/rest', (_req: Request, res: Response) => {
    state.clearRestFaults();
    res.json({ ok: true });
  });

  router.delete('/faults/rest/:id', (req: Request, res: Response) => {
    const id = String(req.params.id);
    const before = state.restFaults.length;
    state.restFaults = state.restFaults.filter((f) => f.id !== id);
    if (state.restFaults.length !== before) {
      state.emitState();
    }
    res.json({ ok: state.restFaults.length !== before });
  });

  router.post('/gateway/disconnect', (req: Request, res: Response) => {
    const affected = gateway.disconnectSession({
      sessionId: typeof req.body?.sessionId === 'string' ? req.body.sessionId : undefined,
      token: typeof req.body?.token === 'string' ? req.body.token : undefined,
      code: typeof req.body?.code === 'number' ? req.body.code : 1006,
      reason: typeof req.body?.reason === 'string' ? req.body.reason : undefined,
      rejectNextIdentify: Boolean(req.body?.rejectNextIdentify),
    });
    res.json({ ok: true, affected });
  });

  router.post('/gateway/heartbeat-stall', (req: Request, res: Response) => {
    const affected = gateway.setHeartbeatStall(
      typeof req.body?.sessionId === 'string' ? req.body.sessionId : undefined,
      Boolean(req.body?.stalled)
    );
    res.json({ ok: true, affected });
  });

  router.post('/voice/disconnect', (req: Request, res: Response) => {
    const affected = voiceGateway.disconnectVoice({
      guildId: typeof req.body?.guildId === 'string' ? req.body.guildId : undefined,
      code: typeof req.body?.code === 'number' ? req.body.code : 4006,
      reason: typeof req.body?.reason === 'string' ? req.body.reason : undefined,
    });
    res.json({ ok: true, affected });
  });

  router.post('/voice/kick', (req: Request, res: Response) => {
    const guildId = typeof req.body?.guildId === 'string' ? req.body.guildId : '';
    if (!guildId) {
      res.status(400).json({ error: 'guildId is required' });
      return;
    }
    const affected = gateway.kickFromVoice(
      guildId,
      typeof req.body?.sessionId === 'string' ? req.body.sessionId : undefined
    );
    res.json({ ok: true, affected });
  });

  router.post('/voice/move', (req: Request, res: Response) => {
    const guildId = typeof req.body?.guildId === 'string' ? req.body.guildId : '';
    if (!guildId) {
      res.status(400).json({ error: 'guildId is required' });
      return;
    }
    const affected = gateway.moveVoiceServer(
      guildId,
      typeof req.body?.sessionId === 'string' ? req.body.sessionId : undefined,
      typeof req.body?.endpoint === 'string' ? req.body.endpoint : undefined
    );
    res.json({ ok: true, affected });
  });

  router.post('/voice/udp-fault', (req: Request, res: Response) => {
    const patch: Record<string, unknown> = {};
    if (typeof req.body?.dropDiscovery === 'boolean') {
      patch.dropDiscovery = req.body.dropDiscovery;
    }
    if (typeof req.body?.dropPacketsPercent === 'number') {
      patch.dropPacketsPercent = Math.max(0, Math.min(100, req.body.dropPacketsPercent));
    }
    if (typeof req.body?.latencyMs === 'number') {
      patch.latencyMs = Math.max(0, req.body.latencyMs);
    }
    const udpFaults = state.updateUdpFaults(patch);
    res.json({ ok: true, udpFaults });
  });

  router.get('/audio/stats', (_req: Request, res: Response) => {
    res.json(analyzer.getStats());
  });

  router.post('/audio/reset', (_req: Request, res: Response) => {
    analyzer.reset();
    state.log('AUDIO', 'Audio analyzer stats reset');
    state.emitState();
    res.json({ ok: true, audio: analyzer.getStats() });
  });

  return router;
}
