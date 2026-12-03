// ==============================================
// routes/bridge.js — Social Gateway OAuth Routes
// ==============================================
// These routes handle the "Bridge" OAuth handshake flow.
// Strategies are conditionally registered in config/passport.js,
// so routes must check for strategy availability before calling
// passport.authenticate() to avoid "Unknown strategy" crashes.

const express = require('express');
const jwt = require('jsonwebtoken');
const { passport } = require('../config/passport');
const db = require('../db');
const { requireSecret } = require('../config/env');

const router = express.Router();
const JWT_SECRET = requireSecret('JWT_SECRET');
const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:5173';

// -----------------------------------------------
// Helper: Check if a Passport strategy is registered
// -----------------------------------------------
function isStrategyRegistered(name) {
  try {
    return !!passport._strategy(name);
  } catch {
    return false;
  }
}

// -----------------------------------------------
// Middleware: Inject Vibe user_id into session
// -----------------------------------------------
function injectVibeUser(req, res, next) {
  let token = req.query.token;
  if (!token && req.cookies && req.cookies.echo_jwt) {
    token = req.cookies.echo_jwt;
  }
  if (!token) {
    return res.status(401).json({ error: 'Missing authentication token. Pass ?token=<jwt> or cookie.' });
  }
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    req.session.echoUserId = decoded.user_id;
    req.session.echoToken = token;
    next();
  } catch (err) {
    return res.status(403).json({ error: 'Invalid or expired token' });
  }
}

// -----------------------------------------------
// Middleware: Authenticate bridge endpoint requests (cookie/header)
// -----------------------------------------------
function authenticateBridgeToken(req, res, next) {
  let token = null;
  if (req.cookies && req.cookies.echo_jwt) {
    token = req.cookies.echo_jwt;
  } else {
    const authHeader = req.headers['authorization'];
    token = authHeader && authHeader.split(' ')[1];
  }

  if (!token) return res.status(401).json({ error: 'Access denied' });

  jwt.verify(token, JWT_SECRET, (err, decoded) => {
    if (err) return res.status(403).json({ error: 'Invalid token' });
    req.user = decoded;
    next();
  });
}

// -----------------------------------------------
// GET /api/bridge/status — Strategy availability
// -----------------------------------------------
// The frontend calls this to know which "Connect" buttons to enable.
router.get('/status', (req, res) => {
  res.json({
    strategies: {
      instagram: isStrategyRegistered('instagram'),
      tiktok: isStrategyRegistered('tiktok'),
      twitter: isStrategyRegistered('twitter'),
    },
  });
});

// -----------------------------------------------
// GET /api/bridge/accounts — List connected accounts
// -----------------------------------------------
router.get('/accounts', authenticateBridgeToken, async (req, res) => {
  try {
    const result = await db.query(
      `SELECT account_id, provider, provider_uid, token_scope, expires_at, last_synced_at, updated_at
       FROM social_accounts WHERE user_id = $1
       ORDER BY provider`,
      [req.user.user_id]
    );

    const accounts = result.rows.map(row => ({
      account_id: row.account_id,
      provider: row.provider,
      provider_uid: row.provider_uid,
      scopes: row.token_scope,
      is_expired: row.expires_at ? new Date(row.expires_at) < new Date() : false,
      last_synced: row.last_synced_at,
      connected_at: row.updated_at,
    }));

    res.json({ accounts });
  } catch (err) {
    console.error('Bridge accounts error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// -----------------------------------------------
// DELETE /api/bridge/accounts/:provider — Disconnect
// -----------------------------------------------
router.delete('/accounts/:provider', authenticateBridgeToken, async (req, res) => {
  try {
    const { provider } = req.params;

    if (!['instagram', 'tiktok', 'twitter'].includes(provider)) {
      return res.status(400).json({ error: 'Invalid provider' });
    }

    await db.query('DELETE FROM social_accounts WHERE user_id = $1 AND provider = $2', [req.user.user_id, provider]);
    res.json({ status: 'disconnected', provider });
  } catch (err) {
    console.error('Bridge disconnect error:', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// -----------------------------------------------
// Generic OAuth route factory (prevents crashes for unregistered strategies)
// -----------------------------------------------
function oauthRoute(provider, scopes) {
  // Initiate OAuth
  router.get(`/auth/${provider}`, injectVibeUser, (req, res, next) => {
    if (!isStrategyRegistered(provider)) {
      return res.redirect(`${FRONTEND_URL}?bridge_error=${provider}&reason=not_configured`);
    }
    passport.authenticate(provider, { scope: scopes })(req, res, next);
  });

  // Callback
  router.get(`/auth/${provider}/callback`, (req, res, next) => {
    if (!isStrategyRegistered(provider)) {
      return res.redirect(`${FRONTEND_URL}?bridge_error=${provider}&reason=not_configured`);
    }
    passport.authenticate(provider, {
      failureRedirect: `${FRONTEND_URL}?bridge_error=${provider}`,
    })(req, res, () => {
      res.redirect(`${FRONTEND_URL}?bridge_connected=${provider}`);
    });
  });
}

// -----------------------------------------------
// Register OAuth routes for all three platforms
// -----------------------------------------------
oauthRoute('instagram', ['instagram_business_basic']);
oauthRoute('tiktok', ['user.info.basic', 'video.list']);
oauthRoute('twitter', ['tweet.read', 'users.read', 'like.read', 'bookmark.read', 'offline.access']);

module.exports = router;
