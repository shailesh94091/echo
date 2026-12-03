// ==============================================
// config/passport.js — OAuth Strategy Configuration
// ==============================================
// This file configures Passport.js with OAuth2 strategies for
// Instagram, TikTok, and X (Twitter). Each strategy handles the
// OAuth handshake and upserts tokens into the social_accounts table.

const passport = require('passport');
const OAuth2Strategy = require('passport-oauth2');
const db = require('../db');
const { encrypt } = require('./crypto');

// -----------------------------------------------
// Helper: Upsert social account tokens into DB
// -----------------------------------------------
async function upsertSocialAccount(userId, provider, providerUid, accessToken, refreshToken, expiresAt, scope) {
  const encryptedAccessToken = encrypt(accessToken);
  const encryptedRefreshToken = encrypt(refreshToken);

  const query = `
    INSERT INTO social_accounts (user_id, provider, provider_uid, access_token, refresh_token, token_scope, expires_at, updated_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP)
    ON CONFLICT (user_id, provider) DO UPDATE SET
      provider_uid = EXCLUDED.provider_uid,
      access_token = EXCLUDED.access_token,
      refresh_token = COALESCE(EXCLUDED.refresh_token, social_accounts.refresh_token),
      token_scope = EXCLUDED.token_scope,
      expires_at = EXCLUDED.expires_at,
      updated_at = CURRENT_TIMESTAMP
    RETURNING account_id;
  `;
  const result = await db.query(query, [
    userId,
    provider,
    providerUid,
    encryptedAccessToken,
    encryptedRefreshToken,
    scope,
    expiresAt
  ]);
  return result.rows[0];
}

// -----------------------------------------------
// Passport Session Serialization
// -----------------------------------------------
passport.serializeUser((user, done) => {
  done(null, user.user_id);
});

passport.deserializeUser(async (id, done) => {
  try {
    const result = await db.query('SELECT user_id, username, privacy_level FROM users WHERE user_id = $1', [id]);
    done(null, result.rows[0] || null);
  } catch (err) {
    done(err, null);
  }
});

// -----------------------------------------------
// INSTAGRAM (Meta Graph API — OAuth 2.0)
// -----------------------------------------------
// Docs: https://developers.facebook.com/docs/instagram-platform/instagram-api-with-instagram-login
if (process.env.INSTAGRAM_CLIENT_ID && process.env.INSTAGRAM_CLIENT_ID !== 'your_instagram_client_id') {
  const instagramStrategy = new OAuth2Strategy(
    {
      authorizationURL: 'https://www.instagram.com/oauth/authorize',
      tokenURL: 'https://api.instagram.com/oauth/access_token',
      clientID: process.env.INSTAGRAM_CLIENT_ID,
      clientSecret: process.env.INSTAGRAM_CLIENT_SECRET,
      callbackURL: process.env.INSTAGRAM_CALLBACK_URL,
      passReqToCallback: true,
      scope: ['instagram_business_basic'],
    },
    async (req, accessToken, refreshToken, params, profile, done) => {
      try {
        const userId = req.session.echoUserId;
        if (!userId) return done(new Error('No authenticated Echo user in session'));

        // Fetch Instagram user ID from the Graph API
        const axios = require('axios');
        const igResponse = await axios.get(`https://graph.instagram.com/v21.0/me?fields=user_id,username&access_token=${accessToken}`);
        const providerUid = igResponse.data.user_id || igResponse.data.id;

        const expiresAt = params.expires_in
          ? new Date(Date.now() + params.expires_in * 1000)
          : null;

        await upsertSocialAccount(userId, 'instagram', String(providerUid), accessToken, refreshToken, expiresAt, 'instagram_business_basic');

        const userResult = await db.query('SELECT user_id, username FROM users WHERE user_id = $1', [userId]);
        done(null, userResult.rows[0]);
      } catch (err) {
        done(err);
      }
    }
  );
  instagramStrategy.name = 'instagram';
  passport.use(instagramStrategy);
  console.log('✅ Instagram OAuth strategy registered');
}

// -----------------------------------------------
// TIKTOK (Login Kit — OAuth 2.0)
// -----------------------------------------------
// Docs: https://developers.tiktok.com/doc/login-kit-web
if (process.env.TIKTOK_CLIENT_KEY && process.env.TIKTOK_CLIENT_KEY !== 'your_tiktok_client_key') {
  const tiktokStrategy = new OAuth2Strategy(
    {
      authorizationURL: 'https://www.tiktok.com/v2/auth/authorize/',
      tokenURL: 'https://open.tiktokapis.com/v2/oauth/token/',
      clientID: process.env.TIKTOK_CLIENT_KEY,
      clientSecret: process.env.TIKTOK_CLIENT_SECRET,
      callbackURL: process.env.TIKTOK_CALLBACK_URL,
      passReqToCallback: true,
      scope: ['user.info.basic', 'video.list'],
      customHeaders: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
    },
    async (req, accessToken, refreshToken, params, profile, done) => {
      try {
        const userId = req.session.echoUserId;
        if (!userId) return done(new Error('No authenticated Echo user in session'));

        // Fetch TikTok user info
        const axios = require('axios');
        const ttResponse = await axios.get('https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name', {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        const providerUid = ttResponse.data?.data?.user?.open_id || params.open_id || 'unknown';

        const expiresAt = params.expires_in
          ? new Date(Date.now() + params.expires_in * 1000)
          : null;

        await upsertSocialAccount(userId, 'tiktok', String(providerUid), accessToken, refreshToken, expiresAt, 'user.info.basic,video.list');

        const userResult = await db.query('SELECT user_id, username FROM users WHERE user_id = $1', [userId]);
        done(null, userResult.rows[0]);
      } catch (err) {
        done(err);
      }
    }
  );
  tiktokStrategy.name = 'tiktok';
  passport.use(tiktokStrategy);
  console.log('✅ TikTok OAuth strategy registered');
}

// -----------------------------------------------
// X / TWITTER (OAuth 2.0 with PKCE)
// -----------------------------------------------
// Docs: https://developer.x.com/en/docs/authentication/oauth-2-0
if (process.env.TWITTER_CLIENT_ID && process.env.TWITTER_CLIENT_ID !== 'your_twitter_client_id') {
  const twitterStrategy = new OAuth2Strategy(
    {
      authorizationURL: 'https://twitter.com/i/oauth2/authorize',
      tokenURL: 'https://api.x.com/2/oauth2/token',
      clientID: process.env.TWITTER_CLIENT_ID,
      clientSecret: process.env.TWITTER_CLIENT_SECRET,
      callbackURL: process.env.TWITTER_CALLBACK_URL,
      passReqToCallback: true,
      scope: ['tweet.read', 'users.read', 'like.read', 'bookmark.read', 'offline.access'],
      pkce: true,
      state: true,
    },
    async (req, accessToken, refreshToken, params, profile, done) => {
      try {
        const userId = req.session.echoUserId;
        if (!userId) return done(new Error('No authenticated Echo user in session'));

        // Fetch Twitter user info
        const axios = require('axios');
        const xResponse = await axios.get('https://api.x.com/2/users/me', {
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        const providerUid = xResponse.data?.data?.id || 'unknown';

        const expiresAt = params.expires_in
          ? new Date(Date.now() + params.expires_in * 1000)
          : null;

        await upsertSocialAccount(userId, 'twitter', String(providerUid), accessToken, refreshToken, expiresAt, 'tweet.read,users.read,like.read,bookmark.read,offline.access');

        const userResult = await db.query('SELECT user_id, username FROM users WHERE user_id = $1', [userId]);
        done(null, userResult.rows[0]);
      } catch (err) {
        done(err);
      }
    }
  );
  twitterStrategy.name = 'twitter';
  passport.use(twitterStrategy);
  console.log('✅ X/Twitter OAuth strategy registered');
}

module.exports = { passport, upsertSocialAccount };
