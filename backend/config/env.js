// Central place for secrets. Nothing secret is hardcoded in this repo:
// in production a missing secret stops the server from starting, and in
// development a random one is generated for this run only.
require('dotenv').config();
const crypto = require('crypto');

const isProduction = process.env.NODE_ENV === 'production';
const devSecrets = {};

function requireSecret(name) {
  const value = process.env[name];
  if (value) return value;

  if (isProduction) {
    throw new Error(`${name} is not set. Refusing to start in production without it.`);
  }

  if (!devSecrets[name]) {
    devSecrets[name] = crypto.randomBytes(32).toString('hex');
    console.warn(`[env] ${name} is not set. Using a random value for this run only; add it to .env to keep sessions across restarts.`);
  }
  return devSecrets[name];
}

module.exports = { requireSecret, isProduction };
