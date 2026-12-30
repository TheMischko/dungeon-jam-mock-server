import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import type {
  AudioStatsSnapshot,
  GatewaySessionSnapshot,
  LogCategory,
  MockBotUser,
  MockChannelFixture,
  MockGuildFixture,
  MockLogEntry,
  MockStateSnapshot,
  MockTokenFixture,
  RestFaultRule,
  UdpFaultConfig,
  VoiceConnectionSnapshot,
} from './types';

export const DEFAULT_BOT_USER: MockBotUser = {
  id: '900000000000000001',
  username: 'Dungeon Jam Mock Bot',
  discriminator: '0000',
  avatar: null,
};

export function createDefaultTokens(): MockTokenFixture[] {
  return [
    {
      token: 'mock-valid-token',
      label: 'Primary Mock Bot',
      valid: true,
      user: { ...DEFAULT_BOT_USER },
    },
    {
      token: 'mock-secondary-token',
      label: 'Secondary Mock Bot',
      valid: true,
      user: {
        id: '900000000000000002',
        username: 'Dungeon Jam Mock Bot 2',
        discriminator: '0000',
        avatar: null,
      },
    },
  ];
}

export function createDefaultGuilds(): MockGuildFixture[] {
  return [
    {
      id: '100000000000000001',
      name: 'Tavern Test Guild',
      icon: null,
      channels: [
        { id: '200000000000000001', name: 'General', type: 2, position: 0, bitrate: 64000, userLimit: 0 },
        { id: '200000000000000002', name: 'Combat Music', type: 2, position: 1, bitrate: 96000, userLimit: 0 },
        { id: '200000000000000003', name: 'Town Hall', type: 13, position: 2, bitrate: 64000, userLimit: 0 },
        { id: '200000000000000004', name: 'chat', type: 0, position: 3 },
      ],
    },
    {
      id: '100000000000000002',
      name: 'Dungeon One-Shot',
      icon: null,
      channels: [
        { id: '200000000000000005', name: 'Boss Room', type: 2, position: 0, bitrate: 64000, userLimit: 0 },
      ],
    },
  ];
}

export function redactToken(token: string): string {
  if (token.length <= 10) {
    return `${token.slice(0, 4)}***`;
  }
  return `${token.slice(0, 8)}...${token.slice(-4)}`;
}

export class MockState extends EventEmitter {
  public acceptAnyToken: boolean;
  public readonly tokens = new Map<string, MockTokenFixture>();
  public readonly guilds = new Map<string, MockGuildFixture>();
  public readonly sessions = new Map<string, GatewaySessionSnapshot>();
  public readonly voiceConnections = new Map<string, VoiceConnectionSnapshot>();
  public restFaults: RestFaultRule[] = [];
  public udpFaults: UdpFaultConfig = {
    dropDiscovery: false,
    dropPacketsPercent: 0,
    latencyMs: 0,
  };
  public logs: MockLogEntry[] = [];

  private nextLogId = 1;
  private readonly maxLogs = 500;
  private audioStatsProvider: () => AudioStatsSnapshot;
  private readonly printLogs: boolean;

  constructor(options: {
    acceptAnyToken?: boolean;
    printLogs?: boolean;
    audioStatsProvider: () => AudioStatsSnapshot;
  }) {
    super();
    this.acceptAnyToken = options.acceptAnyToken ?? false;
    this.printLogs = options.printLogs ?? false;
    this.audioStatsProvider = options.audioStatsProvider;
    this.seedDefaults();
  }

  public seedDefaults(): void {
    this.tokens.clear();
    for (const token of createDefaultTokens()) {
      this.tokens.set(token.token, token);
    }
    this.guilds.clear();
    for (const guild of createDefaultGuilds()) {
      this.guilds.set(guild.id, structuredClone(guild));
    }
  }

  public resetFixturesAndFaults(): void {
    this.restFaults = [];
    this.udpFaults = {
      dropDiscovery: false,
      dropPacketsPercent: 0,
      latencyMs: 0,
    };
    this.logs = [];
    this.seedDefaults();
    this.log('SYSTEM', 'Mock state reset to defaults');
    this.emitState();
  }

  public log(category: LogCategory, message: string, data?: Record<string, unknown>): void {
    const entry: MockLogEntry = {
      id: this.nextLogId++,
      timestamp: new Date().toISOString(),
      category,
      message,
      ...(data ? { data } : {}),
    };
    this.logs.push(entry);
    if (this.logs.length > this.maxLogs) {
      this.logs.shift();
    }
    if (this.printLogs) {
      const suffix = data ? ` ${JSON.stringify(data)}` : '';
      console.log(`[mock-discord][${category}] ${message}${suffix}`);
    }
    this.emit('log', entry);
  }

  public emitState(): void {
    this.emit('state', this.getSnapshot());
  }

  public resolveToken(rawToken: string): { valid: boolean; user: MockBotUser } | null {
    const cleaned = rawToken.replace(/^Bot\s+/i, '').trim();
    if (!cleaned) {
      return null;
    }
    const fixture = this.tokens.get(cleaned);
    if (fixture) {
      return {
        valid: fixture.valid,
        user: fixture.user ?? { ...DEFAULT_BOT_USER },
      };
    }
    if (cleaned.startsWith('invalid-')) {
      return { valid: false, user: { ...DEFAULT_BOT_USER } };
    }
    if (this.acceptAnyToken) {
      const hash = crypto.createHash('sha1').update(cleaned).digest('hex').slice(0, 8);
      return {
        valid: true,
        user: {
          id: `900000${parseInt(hash, 16).toString().padStart(12, '0').slice(0, 12)}`,
          username: `Mock Bot (${redactToken(cleaned)})`,
          discriminator: '0000',
          avatar: null,
        },
      };
    }
    return null;
  }

  public upsertToken(fixture: MockTokenFixture): void {
    const existing = this.tokens.get(fixture.token);
    this.tokens.set(fixture.token, {
      token: fixture.token,
      label: fixture.label ?? existing?.label ?? redactToken(fixture.token),
      valid: fixture.valid,
      user: fixture.user ?? existing?.user ?? {
        ...DEFAULT_BOT_USER,
        id: `9${Date.now().toString().slice(-17).padStart(17, '0')}`,
      },
    });
    this.log('SYSTEM', 'Updated token fixture', {
      token: redactToken(fixture.token),
      valid: fixture.valid,
    });
    this.emitState();
  }

  public removeToken(token: string): boolean {
    const deleted = this.tokens.delete(token);
    if (deleted) {
      this.log('SYSTEM', 'Removed token fixture', { token: redactToken(token) });
      this.emitState();
    }
    return deleted;
  }

  public upsertGuild(guild: MockGuildFixture): void {
    this.guilds.set(guild.id, structuredClone(guild));
    this.log('SYSTEM', 'Upserted guild fixture', { guildId: guild.id, name: guild.name });
    this.emitState();
  }

  public removeGuild(guildId: string): boolean {
    const deleted = this.guilds.delete(guildId);
    if (deleted) {
      this.log('SYSTEM', 'Removed guild fixture', { guildId });
      this.emitState();
    }
    return deleted;
  }

  public addChannel(guildId: string, channel: MockChannelFixture): MockGuildFixture | null {
    const guild = this.guilds.get(guildId);
    if (!guild) {
      return null;
    }
    const existingIndex = guild.channels.findIndex((c) => c.id === channel.id);
    if (existingIndex >= 0) {
      guild.channels[existingIndex] = structuredClone(channel);
    } else {
      guild.channels.push({
        ...structuredClone(channel),
        position: channel.position ?? guild.channels.length,
      });
    }
    this.log('SYSTEM', 'Upserted channel fixture', {
      guildId,
      channelId: channel.id,
      name: channel.name,
      type: channel.type,
    });
    this.emitState();
    return guild;
  }

  public removeChannel(guildId: string, channelId: string): MockGuildFixture | null {
    const guild = this.guilds.get(guildId);
    if (!guild) {
      return null;
    }
    guild.channels = guild.channels.filter((c) => c.id !== channelId);
    this.log('SYSTEM', 'Removed channel fixture', { guildId, channelId });
    this.emitState();
    return guild;
  }

  public findChannel(channelId: string): { guild: MockGuildFixture; channel: MockChannelFixture } | null {
    for (const guild of this.guilds.values()) {
      const channel = guild.channels.find((c) => c.id === channelId);
      if (channel) {
        return { guild, channel };
      }
    }
    return null;
  }

  public addRestFault(rule: Omit<RestFaultRule, 'id'> & { id?: string }): RestFaultRule {
    const created: RestFaultRule = {
      id: rule.id ?? crypto.randomUUID(),
      method: rule.method?.toUpperCase(),
      pathPattern: rule.pathPattern,
      status: rule.status,
      message: rule.message,
      retryAfterMs: rule.retryAfterMs,
      latencyMs: rule.latencyMs,
      dropSocket: rule.dropSocket,
      remainingCalls: rule.remainingCalls === undefined ? null : rule.remainingCalls,
    };
    this.restFaults.push(created);
    this.log('FAULT', 'Added REST fault rule', { ...created });
    this.emitState();
    return created;
  }

  public matchAndConsumeRestFault(method: string, reqPath: string): RestFaultRule | null {
    const upperMethod = method.toUpperCase();
    for (let i = 0; i < this.restFaults.length; i++) {
      const rule = this.restFaults[i];
      if (rule.method && rule.method !== upperMethod) {
        continue;
      }
      if (rule.pathPattern && !new RegExp(rule.pathPattern).test(reqPath)) {
        continue;
      }
      if (rule.remainingCalls !== null && rule.remainingCalls !== undefined) {
        rule.remainingCalls -= 1;
        if (rule.remainingCalls <= 0) {
          this.restFaults.splice(i, 1);
          this.emitState();
        }
      }
      return rule;
    }
    return null;
  }

  public clearRestFaults(): void {
    this.restFaults = [];
    this.log('FAULT', 'Cleared all REST fault rules');
    this.emitState();
  }

  public updateUdpFaults(patch: Partial<UdpFaultConfig>): UdpFaultConfig {
    this.udpFaults = {
      ...this.udpFaults,
      ...patch,
    };
    this.log('FAULT', 'Updated UDP fault config', { ...this.udpFaults });
    this.emitState();
    return { ...this.udpFaults };
  }

  public getSnapshot(): MockStateSnapshot {
    return {
      acceptAnyToken: this.acceptAnyToken,
      tokens: Array.from(this.tokens.values()).map((t) => ({
        tokenPreview: redactToken(t.token),
        token: t.token,
        label: t.label ?? redactToken(t.token),
        valid: t.valid,
        user: t.user ?? { ...DEFAULT_BOT_USER },
      })),
      guilds: Array.from(this.guilds.values()).map((g) => structuredClone(g)),
      sessions: Array.from(this.sessions.values()).map((s) => structuredClone(s)),
      voiceConnections: Array.from(this.voiceConnections.values()).map((v) => ({ ...v })),
      restFaults: this.restFaults.map((f) => ({ ...f })),
      udpFaults: { ...this.udpFaults },
      audio: this.audioStatsProvider(),
    };
  }
}

export function serializeDiscordUser(user: MockBotUser) {
  return {
    id: user.id,
    username: user.username,
    discriminator: user.discriminator,
    global_name: null,
    avatar: user.avatar,
    bot: true,
    flags: 0,
    public_flags: 0,
    verified: true,
    email: null,
    mfa_enabled: false,
  };
}

export function serializeDiscordChannel(guildId: string, channel: MockChannelFixture) {
  const base = {
    id: channel.id,
    type: channel.type,
    guild_id: guildId,
    position: channel.position ?? 0,
    permission_overwrites: [],
    name: channel.name,
    parent_id: null,
  };
  if (channel.type === 2 || channel.type === 13) {
    return {
      ...base,
      bitrate: channel.bitrate ?? 64000,
      user_limit: channel.userLimit ?? 0,
      rtc_region: null,
      video_quality_mode: 1,
    };
  }
  return {
    ...base,
    topic: null,
    nsfw: false,
    rate_limit_per_user: 0,
    last_message_id: null,
  };
}

export function serializePartialGuild(guild: MockGuildFixture) {
  return {
    id: guild.id,
    name: guild.name,
    icon: guild.icon ?? null,
    owner: true,
    permissions: '562949953421311',
    features: [],
  };
}

export function serializeFullGuild(
  guild: MockGuildFixture,
  botUser: MockBotUser,
  voiceStates: Array<Record<string, unknown>> = []
) {
  return {
    id: guild.id,
    name: guild.name,
    icon: guild.icon ?? null,
    icon_hash: null,
    splash: null,
    discovery_splash: null,
    owner_id: botUser.id,
    permissions: '562949953421311',
    afk_channel_id: null,
    afk_timeout: 300,
    widget_enabled: false,
    widget_channel_id: null,
    verification_level: 0,
    default_message_notifications: 0,
    explicit_content_filter: 0,
    roles: [
      {
        id: guild.id,
        name: '@everyone',
        color: 0,
        hoist: false,
        icon: null,
        unicode_emoji: null,
        position: 0,
        permissions: '562949953421311',
        managed: false,
        mentionable: false,
        flags: 0,
      },
    ],
    emojis: [],
    features: [],
    mfa_level: 0,
    application_id: null,
    system_channel_id: null,
    system_channel_flags: 0,
    rules_channel_id: null,
    max_presences: null,
    max_members: 500000,
    vanity_url_code: null,
    description: null,
    banner: null,
    premium_tier: 0,
    premium_subscription_count: 0,
    preferred_locale: 'en-US',
    public_updates_channel_id: null,
    max_video_channel_users: 25,
    max_stage_video_channel_users: 50,
    nsfw_level: 0,
    stickers: [],
    premium_progress_bar_enabled: false,
    safety_alerts_channel_id: null,
    unavailable: false,
    joined_at: new Date('2025-01-01T00:00:00.000Z').toISOString(),
    large: false,
    member_count: 1,
    voice_states: voiceStates,
    members: [
      {
        user: serializeDiscordUser(botUser),
        nick: null,
        avatar: null,
        roles: [],
        joined_at: new Date('2025-01-01T00:00:00.000Z').toISOString(),
        deaf: false,
        mute: false,
        flags: 0,
      },
    ],
    channels: guild.channels.map((c) => serializeDiscordChannel(guild.id, c)),
    threads: [],
    presences: [],
    stage_instances: [],
    guild_scheduled_events: [],
  };
}
