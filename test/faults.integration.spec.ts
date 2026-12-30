import { Client, IntentsBitField } from 'discord.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startMockDiscord, type MockDiscordServer } from '../src/index';

describe('Mock Discord control API & fault injection', () => {
  let server: MockDiscordServer;

  beforeAll(async () => {
    server = await startMockDiscord({
      port: 0,
      voicePort: 0,
      udpPort: 0,
      enableUi: true,
    });
  });

  beforeEach(async () => {
    await server.reset();
  });

  afterAll(async () => {
    await server.stop();
  });

  it('serves health, ca.pem, and dev UI', async () => {
    const health = await fetch(`${server.urls.controlUrl}/health`);
    expect(health.status).toBe(200);
    const healthJson = (await health.json()) as { ok: boolean; apiUrl: string };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.apiUrl).toBe(server.urls.apiUrl);

    const ca = await fetch(`${server.urls.controlUrl}/ca.pem`);
    expect(ca.status).toBe(200);
    expect(await ca.text()).toContain('BEGIN CERTIFICATE');

    const ui = await fetch(`${server.urls.baseUrl}/ui`);
    expect(ui.status).toBe(200);
    expect(await ui.text()).toContain('Dungeon Jam Mock Discord');
  });

  it('injects and consumes one-shot REST faults (429 and 500)', async () => {
    await fetch(`${server.urls.controlUrl}/faults/rest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 429, retryAfterMs: 1500, times: 1, pathPattern: '/users/@me/guilds' }),
    });

    const first = await fetch(`${server.urls.apiUrl}/v10/users/@me/guilds`, {
      headers: { Authorization: 'Bot mock-valid-token' },
    });
    expect(first.status).toBe(429);
    expect(first.headers.get('retry-after')).toBe('1.5');

    const second = await fetch(`${server.urls.apiUrl}/v10/users/@me/guilds`, {
      headers: { Authorization: 'Bot mock-valid-token' },
    });
    expect(second.status).toBe(200);
  });

  it('supports dynamic guild and channel fixture mutations', async () => {
    const addRes = await fetch(
      `${server.urls.controlUrl}/fixtures/guilds/100000000000000001/channels`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: '200000000000000099', name: 'Secret Crypt', type: 2 }),
      }
    );
    expect(addRes.status).toBe(200);

    const listRes = await fetch(`${server.urls.apiUrl}/v10/guilds/100000000000000001/channels`, {
      headers: { Authorization: 'Bot mock-valid-token' },
    });
    const channels = (await listRes.json()) as Array<{ id: string; name: string }>;
    expect(channels.some((c) => c.id === '200000000000000099' && c.name === 'Secret Crypt')).toBe(true);

    await fetch(
      `${server.urls.controlUrl}/fixtures/guilds/100000000000000001/channels/200000000000000099`,
      { method: 'DELETE' }
    );
    expect(
      server.getState().guilds[0].channels.some((c) => c.id === '200000000000000099')
    ).toBe(false);
  });

  it('forces gateway disconnect with custom close codes', async () => {
    const client = new Client({
      intents: [IntentsBitField.Flags.Guilds, IntentsBitField.Flags.GuildVoiceStates],
      rest: { api: server.urls.apiUrl, cdn: server.urls.cdnUrl },
    });

    try {
      const ready = new Promise<void>((resolve) => client.once('clientReady', () => resolve()));
      await client.login('mock-valid-token');
      await ready;

      const disconnected = new Promise<number>((resolve) => {
        client.on('shardDisconnect', (event) => resolve(event.code));
        setTimeout(() => resolve(-1), 5000);
      });

      const res = await fetch(`${server.urls.controlUrl}/gateway/disconnect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: 4014 }),
      });
      const json = (await res.json()) as { affected: number };
      expect(json.affected).toBe(1);

      const code = await disconnected;
      expect(code).toBe(4014);

      // Non-clean close stays briefly with an expiry timestamp and can be dismissed manually
      const stale = server.getState().sessions;
      expect(stale.length).toBe(1);
      expect(stale[0].expiresAt).toBeTruthy();

      const delRes = await fetch(`${server.urls.controlUrl}/sessions/${stale[0].sessionId}`, {
        method: 'DELETE',
      });
      expect(delRes.status).toBe(200);
      expect(server.getState().sessions.length).toBe(0);
    } finally {
      await client.destroy();
    }
  });

  it('removes sessions immediately on clean client disconnect', async () => {
    const client = new Client({
      intents: [IntentsBitField.Flags.Guilds, IntentsBitField.Flags.GuildVoiceStates],
      rest: { api: server.urls.apiUrl, cdn: server.urls.cdnUrl },
    });

    const ready = new Promise<void>((resolve) => client.once('clientReady', () => resolve()));
    await client.login('mock-valid-token');
    await ready;
    expect(server.getState().sessions.length).toBe(1);

    await client.destroy();
    // Wait briefly for the WebSocket close frame to arrive at the server
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(server.getState().sessions.length).toBe(0);
  });
});
