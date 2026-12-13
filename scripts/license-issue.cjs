#!/usr/bin/env node
// Issue a DrumDuino license key for a buyer (seller only — needs the private key).
//   node scripts/license-issue.cjs --name "Buyer Name" --email buyer@example.com [--days 365] [--key ~/.reportly-keys/private.pem]
const { createPrivateKey, sign } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { verifyKey, PREFIX, PRODUCT } = require('../electron/license.cjs');

const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
const name = opt('name');
if (!name) {
  console.error('Usage: node scripts/license-issue.cjs --name "<buyer>" [--email <email>] [--days 365] [--key <private.pem>]');
  process.exit(1);
}
const keyPath = path.resolve(opt('key') || path.join(os.homedir(), '.reportly-keys', 'private.pem'));
if (!fs.existsSync(keyPath)) { console.error(`Private key not found: ${keyPath}`); process.exit(1); }

const now = new Date();
const log = path.join(path.dirname(keyPath), 'issued-drumduino.jsonl');
const seq = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length + 1 : 1;
const days = opt('days') ? Number(opt('days')) : 0;
const info = {
  id: `DD-${now.getFullYear()}-${String(seq).padStart(4, '0')}`,
  product: PRODUCT,
  name,
  ...(opt('email') ? { email: opt('email') } : {}),
  plan: opt('plan') || 'full',
  issued: now.toISOString().slice(0, 10),
  ...(days ? { expires: new Date(now.getTime() + days * 86400000).toISOString().slice(0, 10) } : {}),
};
const head = `${PREFIX}.${Buffer.from(JSON.stringify(info)).toString('base64url')}`;
const key = `${head}.${sign(null, Buffer.from(head), createPrivateKey(fs.readFileSync(keyPath, 'utf8'))).toString('base64url')}`;
const check = verifyKey(key);
if (!check.valid) { console.error(`Key does not verify (${check.reason}) — wrong private key?`); process.exit(1); }
fs.appendFileSync(log, JSON.stringify({ ...info, key }) + '\n');
console.log(`${info.id}  ${info.name}  ${info.expires ? `expires ${info.expires}` : 'perpetual'}`);
console.log(key);
