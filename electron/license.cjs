// Offline license keys for DrumDuino (Ed25519, same scheme as the seller's other products).
// Key format: DD1.<base64url(JSON)>.<base64url(signature over "DD1.<payload>")>
// The key is stored in <userData>/license.txt after activation.
const { createPublicKey, verify } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const PREFIX = 'DD1';
const PRODUCT = 'drumduino';
// Seller's public key (private key stays on the seller's Mac in ~/.reportly-keys/private.pem).
const PUBLIC_KEY = '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAU1hrXyEML2/A8a64w/3a3vJo9ZLJRFmNQoqya1w3oXE=\n-----END PUBLIC KEY-----\n';

function verifyKey(key, now = new Date()) {
  const parts = String(key || '').trim().split('.');
  if (parts.length !== 3 || parts[0] !== PREFIX) return { valid: false, reason: 'not a DrumDuino license key' };
  let ok = false;
  try {
    ok = verify(null, Buffer.from(`${parts[0]}.${parts[1]}`), createPublicKey(PUBLIC_KEY), Buffer.from(parts[2], 'base64url'));
  } catch {
    ok = false;
  }
  if (!ok) return { valid: false, reason: 'invalid key' };
  let info;
  try {
    info = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return { valid: false, reason: 'unreadable key' };
  }
  if (info.product !== PRODUCT) return { valid: false, reason: 'key is for another product' };
  if (info.expires && new Date(info.expires).getTime() < now.getTime()) return { valid: false, reason: `expired on ${info.expires}` };
  return { valid: true, name: info.name, plan: info.plan, expires: info.expires || null };
}

function createLicenseStore(userDataDir) {
  const file = path.join(userDataDir, 'license.txt');
  let cached = null;
  return {
    status() {
      if (cached) return cached;
      const key = process.env.DRUMDUINO_LICENSE || (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
      cached = key ? verifyKey(key) : { valid: false, reason: 'no license key' };
      return cached;
    },
    activate(key) {
      const st = verifyKey(key);
      if (st.valid) {
        fs.mkdirSync(userDataDir, { recursive: true });
        fs.writeFileSync(file, String(key).trim() + '\n');
        cached = st;
      }
      return st;
    },
  };
}

module.exports = { verifyKey, createLicenseStore, PREFIX, PRODUCT };
