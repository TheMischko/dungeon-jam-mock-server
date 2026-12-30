#!/usr/bin/env node
import { startMockDiscord } from './index';

function getFlagValue(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1 || index + 1 >= args.length) {
    return undefined;
  }
  return args[index + 1];
}

function parsePort(value: string | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  const parsed = Number.parseInt(value, 10);
  if (Number.isNaN(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`Invalid port value: ${value}`);
  }
  return parsed;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`Usage: mock-discord [options]

Options:
  --host <addr>           Bind host (default: 127.0.0.1)
  --port <num>            HTTP/REST/Gateway/Control port (default: 4000, 0 for random)
  --voice-port <num>      Voice WSS port (default: 4443, 0 for random)
  --udp-port <num>        Voice UDP port (default: 50000, 0 for random)
  --cert-dir <path>       Directory to persist/reuse generated CA + leaf TLS certs
  --no-ui                 Disable /ui developer dashboard
  --accept-any-token      Accept any bot token except invalid-*
  --no-opus               Disable Opus decoding for RMS audio stats
  --quiet                 Suppress console event logs
`);
    return;
  }

  const server = await startMockDiscord({
    host: getFlagValue(args, '--host') ?? '127.0.0.1',
    port: parsePort(getFlagValue(args, '--port'), 4000),
    voicePort: parsePort(getFlagValue(args, '--voice-port'), 4443),
    udpPort: parsePort(getFlagValue(args, '--udp-port'), 50000),
    certDir: getFlagValue(args, '--cert-dir'),
    enableUi: !args.includes('--no-ui'),
    acceptAnyToken: args.includes('--accept-any-token'),
    decodeOpus: !args.includes('--no-opus'),
    logger: !args.includes('--quiet'),
  });

  console.log('\n=== Dungeon Jam Mock Discord Server ===');
  console.log(`  API URL:          ${server.urls.apiUrl}`);
  console.log(`  Gateway URL:      ${server.urls.gatewayUrl}`);
  console.log(`  Voice WSS:        wss://${server.urls.voiceEndpoint}`);
  console.log(`  Voice UDP port:   ${server.urls.udpPort}`);
  console.log(`  Control API:      ${server.urls.controlUrl}`);
  if (server.urls.uiUrl) {
    console.log(`  Dev UI:           ${server.urls.uiUrl}`);
  }
  console.log(`  CA Cert Path:     ${server.urls.caCertPath}`);
  console.log('\nSeeded valid tokens: mock-valid-token, mock-secondary-token');
  console.log('Launch Dungeon Jam in mock mode with:');
  console.log(`  DISCORD_API_URL=${server.urls.apiUrl}`);
  console.log(`  NODE_EXTRA_CA_CERTS=${server.urls.caCertPath}\n`);

  const shutdown = async () => {
    console.log('\nShutting down mock Discord server...');
    await server.stop();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('Failed to start mock Discord server:', err);
  process.exit(1);
});
