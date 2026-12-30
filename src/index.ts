import http from 'node:http';
import path from 'node:path';
import express, { Request, Response } from 'express';
import { AudioAnalyzer } from './audio-analyzer';
import { cleanupTlsMaterials, ensureTlsMaterials } from './certs';
import { createControlRouter } from './control';
import { MockGatewayServer } from './gateway';
import { createDiscordRestRouter } from './rest';
import { MockState } from './state';
import type {
  AudioStatsSnapshot,
  MockDiscordServer,
  MockDiscordServerOptions,
  MockDiscordServerUrls,
  MockStateSnapshot,
} from './types';
import { MockVoiceGatewayServer } from './voice-gateway';
import { VoiceUdpServer } from './voice-udp';

export * from './types';

export async function startMockDiscord(
  options: MockDiscordServerOptions = {}
): Promise<MockDiscordServer> {
  const host = options.host ?? '127.0.0.1';
  const requestedPort = options.port ?? 0;
  const requestedVoicePort = options.voicePort ?? 0;
  const requestedUdpPort = options.udpPort ?? 0;
  const enableUi = options.enableUi ?? true;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 45_000;
  const voiceHeartbeatIntervalMs = options.voiceHeartbeatIntervalMs ?? 15_000;

  const tls = ensureTlsMaterials(options.certDir);
  const analyzer = new AudioAnalyzer(options.decodeOpus ?? true);
  const state = new MockState({
    acceptAnyToken: options.acceptAnyToken ?? false,
    printLogs: options.logger ?? false,
    audioStatsProvider: () => analyzer.getStats(),
  });

  const udp = new VoiceUdpServer(state, analyzer);
  const udpPort = await udp.start(host, requestedUdpPort);

  const voiceGateway = new MockVoiceGatewayServer(state, tls, udp, voiceHeartbeatIntervalMs);
  const voicePort = await voiceGateway.start(host, requestedVoicePort);

  let httpPort = requestedPort;
  const getGatewayUrl = () => `ws://${host}:${httpPort}/gateway`;
  const getVoiceEndpoint = () => voiceGateway.getEndpoint(host);

  const gateway = new MockGatewayServer(state, {
    heartbeatIntervalMs,
    getGatewayUrl,
    getVoiceEndpoint,
    onVoiceAllocation: (allocation) => voiceGateway.registerAllocation(allocation),
    onVoiceLeave: (guildId, sessionId) => voiceGateway.handleVoiceLeave(guildId, sessionId),
  });

  const getUrls = (): MockDiscordServerUrls => {
    const baseUrl = `http://${host}:${httpPort}`;
    return {
      host,
      httpPort,
      voicePort,
      udpPort,
      baseUrl,
      apiUrl: `${baseUrl}/api`,
      cdnUrl: `${baseUrl}/cdn`,
      gatewayUrl: getGatewayUrl(),
      voiceEndpoint: getVoiceEndpoint(),
      controlUrl: `${baseUrl}/__control`,
      uiUrl: enableUi ? `${baseUrl}/ui` : null,
      caCertPath: tls.caCertPath,
    };
  };

  const resetAll = async (): Promise<void> => {
    gateway.reset();
    voiceGateway.reset();
    analyzer.reset();
    state.resetFixturesAndFaults();
  };

  const app = express();
  app.use('/api/v10', createDiscordRestRouter(state, getGatewayUrl));
  app.use('/api', createDiscordRestRouter(state, getGatewayUrl));
  app.use('/cdn', (_req: Request, res: Response) => {
    res.status(404).end();
  });
  app.use(
    '/__control',
    createControlRouter({
      state,
      gateway,
      voiceGateway,
      analyzer,
      caCertPem: tls.caCertPem,
      getUrls,
      resetAll,
    })
  );

  if (enableUi) {
    const uiPath = path.join(__dirname, 'ui', 'index.html');
    app.get('/', (_req: Request, res: Response) => {
      res.redirect('/ui');
    });
    app.get('/ui', (_req: Request, res: Response) => {
      res.sendFile(uiPath);
    });
  }

  const httpServer = http.createServer(app);
  httpServer.on('upgrade', (req, socket, head) => {
    const urlPath = (req.url ?? '').split('?')[0];
    if (urlPath === '/gateway' || urlPath === '/') {
      gateway.handleUpgrade(req, socket, head);
    } else {
      socket.destroy();
    }
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(requestedPort, host, () => {
      httpServer.off('error', reject);
      const addr = httpServer.address();
      httpPort = typeof addr === 'object' && addr ? addr.port : requestedPort;
      resolve();
    });
  });

  const urls = getUrls();
  state.log('SYSTEM', 'Mock Discord server started', {
    apiUrl: urls.apiUrl,
    gatewayUrl: urls.gatewayUrl,
    voiceEndpoint: urls.voiceEndpoint,
    udpPort: urls.udpPort,
    uiUrl: urls.uiUrl,
  });

  let stopped = false;
  return {
    urls,
    reset: resetAll,
    getState: (): MockStateSnapshot => state.getSnapshot(),
    getAudioStats: (): AudioStatsSnapshot => analyzer.getStats(),
    stop: async (): Promise<void> => {
      if (stopped) {
        return;
      }
      stopped = true;
      await gateway.close();
      await voiceGateway.close();
      await udp.close();
      analyzer.dispose();
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections?.();
      });
      cleanupTlsMaterials(tls);
    },
  };
}
