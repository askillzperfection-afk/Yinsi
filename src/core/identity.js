'use strict';
// Each Yinsi install has one identity: an ECDSA P-256 key and a self-signed
// certificate. The certificate's SHA-256 fingerprint is the "identity code"
// you give your peer. TLS 1.3 proves possession of the key, so pinning the
// fingerprint authenticates the other side with no certificate authority.
//
// The certificate is built here with Node's own crypto and a minimal DER
// encoder: no third-party packages.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readText, writeText, writeAtomic } = require('./vault');

const KEY_FILE = 'identity-key.pem';
const CERT_FILE = 'identity-cert.pem';

// ---------- minimal DER encoding ----------
function derLen(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  while (n > 0) { bytes.unshift(n & 0xff); n >>= 8; }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
const tlv = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
};
const seq = (...p) => tlv(0x30, ...p);
const set = (...p) => tlv(0x31, ...p);
const explicit = (n, ...p) => tlv(0xa0 + n, ...p);
const octets = (b) => tlv(0x04, b);
const bitString = (b) => tlv(0x03, Buffer.from([0]), b);
const utf8 = (s) => tlv(0x0c, Buffer.from(s, 'utf8'));
const bool = (v) => tlv(0x01, Buffer.from([v ? 0xff : 0]));

function integer(buf) {
  let b = Buffer.from(buf);
  while (b.length > 1 && b[0] === 0 && !(b[1] & 0x80)) b = b.subarray(1);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return tlv(0x02, b);
}

function oid(str) {
  const nums = str.split('.').map(Number);
  const out = [40 * nums[0] + nums[1]];
  for (const n of nums.slice(2)) {
    const stack = [n & 0x7f];
    let v = n >> 7;
    while (v > 0) { stack.unshift((v & 0x7f) | 0x80); v >>= 7; }
    out.push(...stack);
  }
  return tlv(0x06, Buffer.from(out));
}

function time(d) {
  const p = (n) => String(n).padStart(2, '0');
  const y = d.getUTCFullYear();
  const rest = `${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  return y < 2050 ? tlv(0x17, Buffer.from(`${String(y).slice(2)}${rest}`)) // UTCTime
    : tlv(0x18, Buffer.from(`${y}${rest}`)); // GeneralizedTime
}

function selfSignedCert(privateKey, publicKey, commonName, notBefore, notAfter) {
  const ecdsaSha256 = seq(oid('1.2.840.10045.4.3.2'));
  const name = seq(set(seq(oid('2.5.4.3'), utf8(commonName))));
  const extensions = explicit(3, seq(
    seq(oid('2.5.29.19'), bool(true), octets(seq())), // basicConstraints: not a CA
    seq(oid('2.5.29.15'), bool(true), octets(tlv(0x03, Buffer.from([0x07, 0x80])))), // keyUsage: digitalSignature
  ));
  const tbs = seq(
    explicit(0, integer([2])), // v3
    integer(crypto.randomBytes(16)),
    ecdsaSha256,
    name,
    seq(time(notBefore), time(notAfter)),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
    extensions,
  );
  const sig = crypto.sign('sha256', tbs, { key: privateKey, dsaEncoding: 'der' });
  const der = seq(tbs, ecdsaSha256, bitString(sig));
  const b64 = der.toString('base64').match(/.{1,64}/g).join('\n');
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
}

// ---------- identity ----------
function fingerprintOf(certPem) {
  return normalizeFingerprint(new crypto.X509Certificate(certPem).fingerprint256);
}

/** Strip everything but hex digits and upper-case it. Returns '' if invalid. */
function normalizeFingerprint(text) {
  const hex = String(text || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  return hex.length === 64 ? hex : '';
}

/** "AB12CD34..." -> "AB12 CD34 ..." for reading aloud / comparing. */
function formatFingerprint(fp) {
  return (fp || '').match(/.{1,4}/g)?.join(' ') ?? '';
}

/**
 * Load this install's identity, or make one. With a vault, the private key is
 * stored encrypted (identity-key.pem.enc); the certificate is public and stays
 * plain.
 */
async function loadOrCreateIdentity(dir, vault = null) {
  fs.mkdirSync(dir, { recursive: true });
  const keyPath = path.join(dir, KEY_FILE);
  const certPath = path.join(dir, CERT_FILE);
  if (fs.existsSync(certPath)) {
    const key = await readText(vault, keyPath); // throws VaultLockedError if it can't be decrypted
    if (key) {
      const cert = fs.readFileSync(certPath, 'utf8');
      return { key, cert, fingerprint: fingerprintOf(cert) };
    }
  }
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const cert = selfSignedCert(
    privateKey, publicKey, 'Yinsi peer',
    new Date(Date.now() - 24 * 3600 * 1000), new Date('2125-01-01T00:00:00Z'),
  );
  // Sanity check: Node must parse it and the signature must verify.
  const x = new crypto.X509Certificate(cert);
  if (!x.verify(publicKey)) throw new Error('Generated certificate failed to verify');
  const key = privateKey.export({ type: 'pkcs8', format: 'pem' });
  await writeText(vault, keyPath, key, { flush: true });
  await writeAtomic(certPath, cert, true);
  return { key, cert, fingerprint: fingerprintOf(cert) };
}

module.exports = { loadOrCreateIdentity, normalizeFingerprint, formatFingerprint, fingerprintOf };
