const crypto = require('crypto');
const { requireSecret } = require('./env');

const ALGORITHM = 'aes-256-gcm';

// Use ENCRYPTION_KEY when set; otherwise derive the key from JWT_SECRET (never from a hardcoded value)
const ENCRYPTION_KEY = process.env.ENCRYPTION_KEY 
  ? Buffer.from(process.env.ENCRYPTION_KEY, 'hex')
  : crypto.scryptSync(requireSecret('JWT_SECRET'), 'vibe_salt_2026', 32);

if (!process.env.ENCRYPTION_KEY) {
  console.warn('⚠️  WARNING: ENCRYPTION_KEY not defined in .env. Falling back to key derived from JWT_SECRET.');
}

/**
 * Encrypts a string value using AES-256-GCM
 * Returns formatted string: ivHex:tagHex:encryptedHex
 */
function encrypt(text) {
  if (!text) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, ENCRYPTION_KEY, iv);
  let encrypted = cipher.update(text, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const tag = cipher.getAuthTag().toString('hex');
  return `${iv.toString('hex')}:${tag}:${encrypted}`;
}

/**
 * Decrypts a string value using AES-256-GCM
 * Supports plain-text fallback for backward compatibility
 */
function decrypt(encryptedText) {
  if (!encryptedText) return null;
  try {
    const parts = encryptedText.split(':');
    if (parts.length !== 3) {
      // Return as-is if the format is not iv:tag:ciphertext (plain text fallback)
      return encryptedText;
    }
    const iv = Buffer.from(parts[0], 'hex');
    const tag = Buffer.from(parts[1], 'hex');
    const ciphertext = parts[2];

    const decipher = crypto.createDecipheriv(ALGORITHM, ENCRYPTION_KEY, iv);
    decipher.setAuthTag(tag);
    let decrypted = decipher.update(ciphertext, 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    return decrypted;
  } catch (err) {
    console.error('⚠️ Decryption failed (treating as plain text):', err.message);
    return encryptedText;
  }
}

module.exports = { encrypt, decrypt };
