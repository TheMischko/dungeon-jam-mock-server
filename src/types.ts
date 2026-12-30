export type DiscordChannelType = 0 | 2 | 13;

export interface MockChannelFixture {
  id: string;
  name: string;
  type: DiscordChannelType;
  position?: number;
  bitrate?: number;
  userLimit?: number;
}

export interface MockGuildFixture {
  id: string;
  name: string;
  icon?: string | null;
  channels: MockChannelFixture[];
}

export interface MockBotUser {
  id: string;
  username: string;
  discriminator: string;
  avatar: string | null;
}

export interface MockTokenFixture {
  token: string;
  label?: string;
  valid: boolean;
  user?: MockBotUser;
}

export interface RestFaultRule {
  id: string;
  method?: string;
  pathPattern?: string;
  status: number;
  message?: string;
  retryAfterMs?: number;
  latencyMs?: number;
  dropSocket?: boolean;
  remainingCalls?: number | null;
}

export interface UdpFaultConfig {
  dropDiscovery: boolean;
  dropPacketsPercent: number;
  latencyMs: number;
}

export type LogCategory = 'REST' | 'GW' | 'VOICE' | 'AUDIO' | 'FAULT' | 'SYSTEM';

export interface MockLogEntry {
  id: number;
  timestamp: string;
  category: LogCategory;
  message: string;
  data?: Record<string, unknown>;
}

export interface GatewaySessionSnapshot {
  sessionId: string;
  tokenPreview: string;
  userId: string;
  username: string;
  status: 'connecting' | 'connected' | 'resuming' | 'disconnected';
  sequence: number;
  connectedAt: string;
  lastHeartbeatAt: string | null;
  expiresAt?: string | null;
  stallHeartbeats: boolean;
  voiceStates: Record<string, { channelId: string | null; selfMute: boolean; selfDeaf: boolean }>;
}

export interface VoiceConnectionSnapshot {
  guildId: string;
  channelId: string | null;
  userId: string;
  sessionId: string;
  endpoint: string;
  ssrc: number;
  status: 'identifying' | 'handshaking' | 'ready' | 'resuming' | 'closed';
  speaking: boolean;
  encryptionMode: string | null;
  udpAddress: string | null;
  udpPort: number | null;
  connectedAt: string;
  lastHeartbeatAt: string | null;
  lastSpeakingAt: string | null;
}

export interface AudioStatsSnapshot {
  packetsReceived: number;
  bytesReceived: number;
  decryptErrors: number;
  droppedByFault: number;
  sequenceGaps: number;
  packetsPerSec: number;
  bytesPerSec: number;
  isSpeaking: boolean;
  lastRms: number;
  peakRms: number;
  maxSamplePeak: number;
  maxSilenceMs: number;
  lastPacketAt: string | null;
  opusDecodingEnabled: boolean;
}

export interface MockStateSnapshot {
  acceptAnyToken: boolean;
  tokens: Array<{
    tokenPreview: string;
    token: string;
    label: string;
    valid: boolean;
    user: MockBotUser;
  }>;
  guilds: MockGuildFixture[];
  sessions: GatewaySessionSnapshot[];
  voiceConnections: VoiceConnectionSnapshot[];
  restFaults: RestFaultRule[];
  udpFaults: UdpFaultConfig;
  audio: AudioStatsSnapshot;
}

export interface MockDiscordServerOptions {
  host?: string;
  port?: number;
  voicePort?: number;
  udpPort?: number;
  certDir?: string;
  enableUi?: boolean;
  acceptAnyToken?: boolean;
  heartbeatIntervalMs?: number;
  voiceHeartbeatIntervalMs?: number;
  decodeOpus?: boolean;
  logger?: boolean;
}

export interface MockDiscordServerUrls {
  host: string;
  httpPort: number;
  voicePort: number;
  udpPort: number;
  baseUrl: string;
  apiUrl: string;
  cdnUrl: string;
  gatewayUrl: string;
  voiceEndpoint: string;
  controlUrl: string;
  uiUrl: string | null;
  caCertPath: string;
}

export interface MockDiscordServer {
  urls: MockDiscordServerUrls;
  reset(): Promise<void>;
  stop(): Promise<void>;
  getState(): MockStateSnapshot;
  getAudioStats(): AudioStatsSnapshot;
}
