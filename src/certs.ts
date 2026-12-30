import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import forge from 'node-forge';

export interface TlsMaterials {
  caCertPem: string;
  certPem: string;
  keyPem: string;
  caCertPath: string;
  certDir: string;
  ephemeral: boolean;
}

function randomSerialHex(): string {
  // Ensure positive ASN.1 integer (clear MSB of first byte)
  const bytes = forge.random.getBytesSync(16);
  const first = bytes.charCodeAt(0) & 0x7f;
  const normalized = String.fromCharCode(first === 0 ? 1 : first) + bytes.slice(1);
  return forge.util.bytesToHex(normalized);
}

/**
 * Generates a self-signed CA and a localhost/127.0.0.1 leaf certificate signed by that CA.
 * Using a proper CA + leaf cert with SAN entries ensures Node/Electron TLS verification succeeds
 * cleanly when NODE_EXTRA_CA_CERTS points to `caCertPath`.
 */
export function ensureTlsMaterials(customCertDir?: string): TlsMaterials {
  const ephemeral = !customCertDir;
  const certDir = customCertDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'dungeon-jam-mock-certs-'));
  fs.mkdirSync(certDir, { recursive: true });

  const caCertPath = path.join(certDir, 'ca.pem');
  const leafCertPath = path.join(certDir, 'server.pem');
  const leafKeyPath = path.join(certDir, 'server-key.pem');

  if (
    customCertDir &&
    fs.existsSync(caCertPath) &&
    fs.existsSync(leafCertPath) &&
    fs.existsSync(leafKeyPath)
  ) {
    return {
      caCertPem: fs.readFileSync(caCertPath, 'utf8'),
      certPem: fs.readFileSync(leafCertPath, 'utf8'),
      keyPem: fs.readFileSync(leafKeyPath, 'utf8'),
      caCertPath,
      certDir,
      ephemeral: false,
    };
  }

  const now = new Date();
  const notBefore = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const notAfter = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000);

  // 1. Root CA
  const caKeys = forge.pki.rsa.generateKeyPair(2048);
  const caCert = forge.pki.createCertificate();
  caCert.publicKey = caKeys.publicKey;
  caCert.serialNumber = randomSerialHex();
  caCert.validity.notBefore = notBefore;
  caCert.validity.notAfter = notAfter;

  const caAttrs = [{ name: 'commonName', value: 'Dungeon Jam Mock Discord Root CA' }];
  caCert.setSubject(caAttrs);
  caCert.setIssuer(caAttrs);
  caCert.setExtensions([
    { name: 'basicConstraints', cA: true, critical: true },
    { name: 'keyUsage', keyCertSign: true, cRLSign: true, digitalSignature: true, critical: true },
    { name: 'subjectKeyIdentifier' },
  ]);
  caCert.sign(caKeys.privateKey, forge.md.sha256.create());

  // 2. Leaf server certificate for localhost & 127.0.0.1
  const leafKeys = forge.pki.rsa.generateKeyPair(2048);
  const leafCert = forge.pki.createCertificate();
  leafCert.publicKey = leafKeys.publicKey;
  leafCert.serialNumber = randomSerialHex();
  leafCert.validity.notBefore = notBefore;
  leafCert.validity.notAfter = notAfter;

  leafCert.setSubject([{ name: 'commonName', value: '127.0.0.1' }]);
  leafCert.setIssuer(caCert.subject.attributes);
  leafCert.setExtensions([
    { name: 'basicConstraints', cA: false, critical: true },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
    { name: 'extKeyUsage', serverAuth: true },
    {
      name: 'subjectAltName',
      altNames: [
        { type: 2, value: 'localhost' },
        { type: 7, ip: '127.0.0.1' },
      ],
    },
    { name: 'subjectKeyIdentifier' },
    {
      name: 'authorityKeyIdentifier',
      keyIdentifier: (caCert.generateSubjectKeyIdentifier() as forge.util.ByteStringBuffer).getBytes(),
    },
  ]);
  leafCert.sign(caKeys.privateKey, forge.md.sha256.create());

  const caCertPem = forge.pki.certificateToPem(caCert);
  const certPem = forge.pki.certificateToPem(leafCert);
  const keyPem = forge.pki.privateKeyToPem(leafKeys.privateKey);

  fs.writeFileSync(caCertPath, caCertPem, 'utf8');
  fs.writeFileSync(leafCertPath, certPem, 'utf8');
  fs.writeFileSync(leafKeyPath, keyPem, 'utf8');

  return { caCertPem, certPem, keyPem, caCertPath, certDir, ephemeral };
}

export function cleanupTlsMaterials(materials: TlsMaterials): void {
  if (!materials.ephemeral) {
    return;
  }
  try {
    fs.rmSync(materials.certDir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup for ephemeral temp cert dir
  }
}
