import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { ChannelType, Client, IntentsBitField } from 'discord.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startMockDiscord, type MockDiscordServer } from '../src/index';
import { decryptAeadAes256GcmRtpSize } from '../src/voice-udp';
import { AudioAnalyzer } from '../src/audio-analyzer';

const execFileAsync = promisify(execFile);

describe('Mock Discord protocol integration', () => {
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

  it('connects a real discord.js client and fetches guilds and channels', async () => {
    const client = new Client({
      intents: [IntentsBitField.Flags.Guilds, IntentsBitField.Flags.GuildVoiceStates],
      rest: { api: server.urls.apiUrl, cdn: server.urls.cdnUrl },
    });

    try {
      const readyPromise = new Promise<void>((resolve) => client.once('clientReady', () => resolve()));
      await client.login('mock-valid-token');
      await readyPromise;

      const guilds = await client.guilds.fetch();
      expect(guilds.size).toBe(2);

      const guild = await guilds.get('100000000000000001')!.fetch();
      expect(guild.name).toBe('Tavern Test Guild');

      const channels = await guild.channels.fetch();
      const voiceChannels = Array.from(channels.values()).filter(
        (c) => c?.type === ChannelType.GuildVoice || c?.type === ChannelType.GuildStageVoice
      );
      expect(voiceChannels.map((c) => c!.name)).toEqual(['General', 'Combat Music', 'Town Hall']);

      const state = server.getState();
      expect(state.sessions.length).toBe(1);
      expect(state.sessions[0].status).toBe('connected');
    } finally {
      await client.destroy();
    }
  });

  it('rejects invalid tokens on login', async () => {
    const client = new Client({
      intents: [IntentsBitField.Flags.Guilds, IntentsBitField.Flags.GuildVoiceStates],
      rest: { api: server.urls.apiUrl, cdn: server.urls.cdnUrl },
    });

    try {
      await expect(client.login('invalid-token')).rejects.toThrow();
    } finally {
      await client.destroy();
    }
  });

  it('completes real @discordjs/voice WSS TLS handshake and streams encrypted Opus audio with NODE_EXTRA_CA_CERTS', async () => {
    const script = `
      const { Client, IntentsBitField } = require('discord.js');
      const { joinVoiceChannel, entersState, VoiceConnectionStatus, createAudioPlayer, createAudioResource, StreamType } = require('@discordjs/voice');
      const { PassThrough } = require('node:stream');
      const OpusScript = require('opusscript');

      (async () => {
        const client = new Client({
          intents: [IntentsBitField.Flags.Guilds, IntentsBitField.Flags.GuildVoiceStates],
          rest: { api: process.env.MOCK_API_URL, cdn: process.env.MOCK_CDN_URL },
        });
        const ready = new Promise((r) => client.once('clientReady', r));
        await client.login('mock-valid-token');
        await ready;

        const guild = await client.guilds.fetch('100000000000000001');
        const conn = joinVoiceChannel({
          channelId: '200000000000000001',
          guildId: guild.id,
          adapterCreator: guild.voiceAdapterCreator,
        });
        await entersState(conn, VoiceConnectionStatus.Ready, 10000);

        const encoder = new OpusScript(48000, 2, OpusScript.Application.AUDIO);
        const stream = new PassThrough({ objectMode: true });
        const player = createAudioPlayer();
        const resource = createAudioResource(stream, { inputType: StreamType.Opus });
        conn.subscribe(player);
        player.play(resource);

        // Emit 30 frames (600ms) of a 440Hz stereo sine wave paced at ~20ms
        const frameSize = 960;
        let phase = 0;
        for (let f = 0; f < 30; f++) {
          const pcm = Buffer.alloc(frameSize * 2 * 2);
          for (let i = 0; i < frameSize; i++) {
            const sample = Math.round(Math.sin(phase) * 12000);
            phase += (2 * Math.PI * 440) / 48000;
            pcm.writeInt16LE(sample, i * 4);
            pcm.writeInt16LE(sample, i * 4 + 2);
          }
          stream.write(encoder.encode(pcm, frameSize));
          await new Promise((r) => setTimeout(r, 20));
        }

        await new Promise((r) => setTimeout(r, 400));
        stream.end();
        player.stop(true);
        conn.destroy();
        encoder.delete();
        await client.destroy();
        console.log('VOICE_OK');
      })().catch((err) => {
        console.error(err);
        process.exit(1);
      });
    `;

    expect(fs.existsSync(server.urls.caCertPath)).toBe(true);
    const { stdout } = await execFileAsync(process.execPath, ['-e', script], {
      env: {
        ...process.env,
        NODE_EXTRA_CA_CERTS: server.urls.caCertPath,
        MOCK_API_URL: server.urls.apiUrl,
        MOCK_CDN_URL: server.urls.cdnUrl,
      },
      timeout: 15000,
    });

    expect(stdout).toContain('VOICE_OK');
    const audio = server.getAudioStats();
    expect(audio.packetsReceived).toBeGreaterThan(5);
    expect(audio.decryptErrors).toBe(0);
    if (audio.opusDecodingEnabled) {
      expect(audio.peakRms).toBeGreaterThan(0.05);
    }
  });

  it('decrypts aead_aes256_gcm_rtpsize packets and tracks sequence gaps', () => {
    const key = crypto.randomBytes(32);
    const rtpHeader = Buffer.alloc(12);
    rtpHeader[0] = 0x80;
    rtpHeader[1] = 120;
    rtpHeader.writeUInt16BE(42, 2);
    rtpHeader.writeUInt32BE(960, 4);
    rtpHeader.writeUInt32BE(1234, 8);

    const plaintext = Buffer.from([0x11, 0x22, 0x33, 0x44]);
    const nonce = Buffer.alloc(12);
    nonce.writeUInt32BE(7, 0);

    const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(rtpHeader);
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
    const packet = Buffer.concat([rtpHeader, encrypted, nonce.subarray(0, 4)]);

    const decrypted = decryptAeadAes256GcmRtpSize(packet, key);
    expect(decrypted.equals(plaintext)).toBe(true);

    const analyzer = new AudioAnalyzer(false);
    analyzer.recordPacket(1, plaintext, 32);
    analyzer.recordPacket(4, plaintext, 32); // skipped 2 and 3
    expect(analyzer.getStats().packetsReceived).toBe(2);
    expect(analyzer.getStats().sequenceGaps).toBe(2);
    analyzer.dispose();
  });
});
