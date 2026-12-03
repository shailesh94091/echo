const express = require('express');
const cors = require('cors');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const session = require('express-session');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const http = require('http');
const crypto = require('crypto');
const { Server } = require('socket.io');
const { body, param, validationResult } = require('express-validator');
const db = require('./db');
const { passport } = require('./config/passport');
const bridgeRoutes = require('./routes/bridge');
const { extractTags } = require('./workers/bridge_sync');
const rateLimit = require('express-rate-limit');
const { requireSecret, isProduction } = require('./config/env');

const app = express();
// Behind Render's proxy: needed for correct client IPs (rate limiting) and secure cookies
if (isProduction) app.set('trust proxy', 1);
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: process.env.FRONTEND_URL || 'http://localhost:5173',
    methods: ['GET', 'POST'],
    credentials: true
  }
});

// ============================================
// Security & Middleware
// ============================================
app.use(helmet());
app.use(cookieParser());
app.use(cors({
  origin: process.env.FRONTEND_URL || 'http://localhost:5173',
  credentials: true,
}));
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ limit: '10mb', extended: true }));

// Debug Request Logger
app.use((req, res, next) => {
  console.log(`[DEBUG] ${req.method} ${req.url}`);
  if (req.body && Object.keys(req.body).length > 0) {
    const safeBody = { ...req.body };
    if (safeBody.password) safeBody.password = '***';
    console.log('  Body:', safeBody);
  }
  const originalJson = res.json;
  res.json = function(body) {
    console.log(`  Response [${res.statusCode}]:`, body);
    return originalJson.call(this, body);
  };
  next();
});

// Session middleware (required for Passport OAuth flows)
app.use(session({
  secret: requireSecret('SESSION_SECRET'),
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: process.env.NODE_ENV === 'production',
    maxAge: 30 * 60 * 1000, // 30 minutes (only needed during OAuth handshake)
  },
}));

// Passport initialization
app.use(passport.initialize());
app.use(passport.session());

// Bridge OAuth Routes (Registered after cookieParser so req.cookies is populated)
app.use('/api/bridge', bridgeRoutes);

const JWT_SECRET = requireSecret('JWT_SECRET');

// Slow down password guessing and token abuse on the auth endpoints
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  limit: 20, // per IP
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many attempts. Please try again in a few minutes.' },
});

// ============================================
// Cryptographic Token Helpers (RTR Session Hardening)
// ============================================

// Hash a token using SHA-256
function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

// Issue a refresh token, save its SHA-256 hash to database, and return raw value
async function issueRefreshToken(userId) {
  const rawToken = crypto.randomBytes(32).toString('hex');
  const hashed = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days

  await db.query(
    'INSERT INTO refresh_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, $3)',
    [userId, hashed, expiresAt]
  );
  return rawToken;
}

// Set secure HttpOnly cookies for JWT (15 min) and Refresh Token (7 days)
const setAuthCookies = (res, accessToken, refreshToken) => {
  res.cookie('echo_jwt', accessToken, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge: 15 * 60 * 1000 // 15 minutes
  });

  if (refreshToken) {
    res.cookie('echo_refresh', refreshToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      path: '/api/auth/refresh', // Restrict scope of refresh cookie
      maxAge: 7 * 24 * 60 * 60 * 1000 // 7 days
    });
  }
};

// Middleware for JWT verification (supporting cookies and Authorization header fallback)
const authenticateToken = (req, res, next) => {
  let token = null;
  if (req.cookies && req.cookies.echo_jwt) {
    token = req.cookies.echo_jwt;
  } else {
    const authHeader = req.headers['authorization'];
    token = authHeader && authHeader.split(' ')[1];
  }

  if (!token) return res.status(401).json({ error: 'Access denied' });

  jwt.verify(token, JWT_SECRET, (err, user) => {
    if (err) return res.status(403).json({ error: 'Invalid token' });
    req.user = user;
    next();
  });
};

// ============================================
// Input Validation Schemas
// ============================================
const registerValidation = [
  body('username').trim().isLength({ min: 3, max: 50 }).escape().withMessage('Username must be 3-50 characters'),
  body('email').isEmail().normalizeEmail().withMessage('Must be a valid email'),
  body('password').isLength({ min: 6 }).withMessage('Password must be at least 6 characters')
];

const loginValidation = [
  body('username').trim().escape().notEmpty().withMessage('Username is required'),
  body('password').notEmpty().withMessage('Password is required')
];

const telemetryValidation = [
  body('user_id').isUUID().withMessage('User ID must be a valid UUID'),
  body('event_type').trim().isIn(['Like', 'Save', 'Search']).withMessage('Invalid event type'),
  body('social_source').trim().isIn(['TikTok', 'Instagram', 'Spotify', 'Twitter']).withMessage('Invalid social source'),
  body('tag').trim().isLength({ min: 2, max: 50 }).escape().withMessage('Tag must be 2-50 characters')
];

const chatHistoryValidation = [
  param('userId').isUUID().withMessage('Invalid user ID format')
];

const privacyValidation = [
  body('privacy_level').trim().isIn(['Public', 'FriendsOnly']).withMessage('Invalid privacy level')
];

// ============================================
// Phase 1.1: Authentication & Identity APIs
// ============================================

// Register a new user
app.post('/api/auth/register', authLimiter, registerValidation, async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ error: errors.array()[0].msg });
  }

  const { username, email, password } = req.body;

  try {
    const hashedPassword = await bcrypt.hash(password, 10);
    const result = await db.query(
      'INSERT INTO users (username, email, password_hash) VALUES ($1, $2, $3) RETURNING user_id, username',
      [username, email, hashedPassword]
    );

    const newUser = result.rows[0];
    const token = jwt.sign({ user_id: newUser.user_id, username: newUser.username }, JWT_SECRET, { expiresIn: '15m' });
    const refreshToken = await issueRefreshToken(newUser.user_id);

    // Set secure HttpOnly cookies
    setAuthCookies(res, token, refreshToken);

    res.status(201).json({ user_id: newUser.user_id, token });
  } catch (error) {
    console.error(error);
    if (error.code === '23505') {
      return res.status(409).json({ error: 'Username or email already exists' });
    }
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Login
app.post('/api/auth/login', authLimiter, loginValidation, async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ error: errors.array()[0].msg });
  }

  const { username, password } = req.body;

  try {
    const result = await db.query('SELECT * FROM users WHERE username = $1', [username]);
    const user = result.rows[0];

    if (!user) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const isMatch = await bcrypt.compare(password, user.password_hash);
    if (!isMatch) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const token = jwt.sign({ user_id: user.user_id, username: user.username }, JWT_SECRET, { expiresIn: '15m' });
    const refreshToken = await issueRefreshToken(user.user_id);

    // Set secure HttpOnly cookies
    setAuthCookies(res, token, refreshToken);

    res.json({
      token,
      user: {
        user_id: user.user_id,
        username: user.username,
        privacy_level: user.privacy_level
      }
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Token Refresh with Rotation (RTR)
app.post('/api/auth/refresh', authLimiter, async (req, res) => {
  const refreshToken = req.cookies.echo_refresh;
  if (!refreshToken) {
    return res.status(401).json({ error: 'No refresh token provided' });
  }

  const hashed = hashToken(refreshToken);

  try {
    // Look up the refresh token hash
    const result = await db.query(
      'SELECT * FROM refresh_tokens WHERE token_hash = $1',
      [hashed]
    );

    const activeToken = result.rows[0];
    if (!activeToken) {
      return res.status(401).json({ error: 'Invalid or revoked refresh token' });
    }

    // Check expiration
    if (new Date(activeToken.expires_at) < new Date()) {
      await db.query('DELETE FROM refresh_tokens WHERE token_hash = $1', [hashed]);
      return res.status(401).json({ error: 'Refresh token expired' });
    }

    const userId = activeToken.user_id;

    // Fetch user details for payload
    const userRes = await db.query('SELECT user_id, username, privacy_level FROM users WHERE user_id = $1', [userId]);
    const user = userRes.rows[0];
    if (!user) {
      return res.status(401).json({ error: 'User no longer exists' });
    }

    // Refresh Token Rotation: Delete old, issue new
    await db.query('DELETE FROM refresh_tokens WHERE token_hash = $1', [hashed]);
    const newRefreshToken = await issueRefreshToken(userId);

    // Issue new access token
    const newAccessToken = jwt.sign(
      { user_id: user.user_id, username: user.username },
      JWT_SECRET,
      { expiresIn: '15m' }
    );

    setAuthCookies(res, newAccessToken, newRefreshToken);

    res.json({
      token: newAccessToken,
      user: {
        user_id: user.user_id,
        username: user.username,
        privacy_level: user.privacy_level
      }
    });

  } catch (error) {
    console.error('Error refreshing token:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Logout
app.post('/api/auth/logout', async (req, res) => {
  const refreshToken = req.cookies.echo_refresh;
  if (refreshToken) {
    const hashed = hashToken(refreshToken);
    try {
      await db.query('DELETE FROM refresh_tokens WHERE token_hash = $1', [hashed]);
    } catch (err) {
      console.error('Failed to revoke refresh token on logout:', err.message);
    }
  }
  res.clearCookie('echo_jwt');
  res.clearCookie('echo_refresh', { path: '/api/auth/refresh' });
  res.json({ status: 'Logged out' });
});

// Get current user profile
app.get('/api/users/me', authenticateToken, async (req, res) => {
  try {
    const userResult = await db.query('SELECT user_id, username, privacy_level, profile_photo_url FROM users WHERE user_id = $1', [req.user.user_id]);
    const user = userResult.rows[0];

    if (!user) return res.status(404).json({ error: 'User not found' });

    const tagsResult = await db.query(
      'SELECT tag_name, intent_score FROM echo_tags WHERE user_id = $1 ORDER BY intent_score DESC LIMIT 5',
      [req.user.user_id]
    );

    res.json({
      ...user,
      top_echoes: tagsResult.rows
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Search users by username (excluding current user)
app.get('/api/users/search', authenticateToken, async (req, res) => {
  const queryParam = req.query.q || '';
  if (!queryParam.trim()) {
    return res.json([]);
  }
  try {
    const result = await db.query(
      `SELECT user_id, username, profile_photo_url, privacy_level 
       FROM users 
       WHERE username ILIKE $1 AND user_id != $2 
       LIMIT 10`,
      [`%${queryParam.trim()}%`, req.user.user_id]
    );
    res.json(result.rows);
  } catch (error) {
    console.error('User search error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Update user privacy setting
app.put('/api/users/privacy', authenticateToken, privacyValidation, async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ error: errors.array()[0].msg });
  }

  const { privacy_level } = req.body;
  const userId = req.user.user_id;

  try {
    await db.query('UPDATE users SET privacy_level = $1 WHERE user_id = $2', [privacy_level, userId]);
    res.json({ status: 'Privacy level updated', privacy_level });
  } catch (error) {
    console.error('Privacy update error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ============================================
// Phase 1.2: Telemetry Bridge
// ============================================
app.post('/api/bridge/telemetry', telemetryValidation, async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ error: errors.array()[0].msg });
  }

  const { user_id, event_type, social_source, tag } = req.body;

  try {
    // 1. Log the interaction event
     await db.query(
      'INSERT INTO interaction_events (user_id, event_type, social_source, content_tag) VALUES ($1, $2, $3, $4)',
      [user_id, event_type, social_source, tag]
    );

    // 2. Update the Echo Engine intent score (proper upsert with unique index)
    await db.query(
      `INSERT INTO echo_tags (user_id, tag_name, intent_score)
       VALUES ($1, $2, 10)
       ON CONFLICT (user_id, tag_name) DO UPDATE SET
         intent_score = echo_tags.intent_score + 10,
         last_updated = CURRENT_TIMESTAMP`,
      [user_id, tag]
    );

    res.json({ status: 'Telemetry recorded', updated_tag: tag });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ============================================
// Phase 2: Arena Match Engine (Enhanced)
// ============================================
app.get('/api/arena/matches', authenticateToken, async (req, res) => {
  try {
    const query = `
      WITH my_magnitude AS (
        SELECT SQRT(SUM(intent_score::float * intent_score::float)) as mag
        FROM echo_tags WHERE user_id = $1
      ),
      other_magnitudes AS (
        SELECT user_id, SQRT(SUM(intent_score::float * intent_score::float)) as mag
        FROM echo_tags
        WHERE user_id != $1
        GROUP BY user_id
      ),
      overlap AS (
        SELECT
          other.user_id,
          SUM(LEAST(my_tags.intent_score, other.intent_score)::float) as dot_product,
          COUNT(DISTINCT other.tag_name) as shared_tag_count,
          json_agg(DISTINCT other.tag_name) as common_tags
        FROM echo_tags my_tags
        JOIN echo_tags other ON my_tags.tag_name = other.tag_name AND my_tags.user_id != other.user_id
        WHERE my_tags.user_id = $1
        GROUP BY other.user_id
      )
      SELECT
        o.user_id,
        u.username,
        u.profile_photo_url,
        u.bio,
        o.dot_product,
        o.shared_tag_count,
        o.common_tags,
        CASE
          WHEN mm.mag = 0 OR om.mag = 0 THEN 0
          ELSE ROUND((o.dot_product / (mm.mag * om.mag)) * 100)
        END as sync_percentage
      FROM overlap o
      JOIN users u ON o.user_id = u.user_id
      CROSS JOIN my_magnitude mm
      JOIN other_magnitudes om ON o.user_id = om.user_id
      WHERE u.privacy_level = 'Public'
         OR EXISTS(
           SELECT 1 FROM connections c 
           WHERE ((c.user_id_a = $1 AND c.user_id_b = o.user_id) OR (c.user_id_a = o.user_id AND c.user_id_b = $1))
             AND c.status = 'Matched'
         )
      ORDER BY sync_percentage DESC, o.shared_tag_count DESC
      LIMIT 20;
    `;
    const result = await db.query(query, [req.user.user_id]);

    const matches = result.rows.map(row => ({
      user_id: row.user_id,
      username: row.username,
      profile_photo_url: row.profile_photo_url,
      bio: row.bio,
      sync_percentage: Math.min(100, Number(row.sync_percentage)),
      shared_tag_count: row.shared_tag_count,
      common_tags: row.common_tags,
    }));

    res.json(matches);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ============================================
// Chat logs & Message History
// ============================================
app.get('/api/chat/history/:userId', authenticateToken, chatHistoryValidation, async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ error: errors.array()[0].msg });
  }

  const myId = req.user.user_id;
  const otherId = req.params.userId;

  try {
    const query = `
      SELECT message_id, sender_id, receiver_id, message_text, created_at
      FROM messages
      WHERE (sender_id = $1 AND receiver_id = $2)
         OR (sender_id = $2 AND receiver_id = $1)
      ORDER BY created_at ASC;
    `;
    const result = await db.query(query, [myId, otherId]);
    res.json(result.rows);
  } catch (error) {
    console.error('Error loading chat history:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ============================================
// Phase 9: Social Connections, Notifications, Posts, Likes, Comments
// ============================================

// PUT /api/users/profile-photo — Update profile photo URL
app.put('/api/users/profile-photo', authenticateToken, async (req, res) => {
  const { profile_photo_url } = req.body;
  if (!profile_photo_url || !profile_photo_url.trim()) {
    return res.status(400).json({ error: 'profile_photo_url is required' });
  }
  try {
    await db.query('UPDATE users SET profile_photo_url = $1 WHERE user_id = $2', [profile_photo_url.trim(), req.user.user_id]);
    res.json({ status: 'Profile photo updated', profile_photo_url });
  } catch (error) {
    console.error('Profile photo update error:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/users/stats — Retrieve followers and following lists
app.get('/api/users/stats', authenticateToken, async (req, res) => {
  const userId = req.user.user_id;
  try {
    // Followers: Matched, or who sent us a request
    const followersRes = await db.query(
      `SELECT u.user_id, u.username, u.profile_photo_url 
       FROM connections c
       JOIN users u ON (c.user_id_a = u.user_id AND c.user_id_b = $1)
       WHERE c.status IN ('Matched', 'Pending')
       UNION
       SELECT u.user_id, u.username, u.profile_photo_url
       FROM connections c
       JOIN users u ON (c.user_id_b = u.user_id AND c.user_id_a = $1)
       WHERE c.status = 'Matched'`,
      [userId]
    );
    
    // Following: Matched, or we sent them a request
    const followingRes = await db.query(
      `SELECT u.user_id, u.username, u.profile_photo_url 
       FROM connections c
       JOIN users u ON (c.user_id_b = u.user_id AND c.user_id_a = $1)
       WHERE c.status IN ('Matched', 'Pending')
       UNION
       SELECT u.user_id, u.username, u.profile_photo_url
       FROM connections c
       JOIN users u ON (c.user_id_a = u.user_id AND c.user_id_b = $1)
       WHERE c.status = 'Matched'`,
      [userId]
    );

    res.json({
      followers: followersRes.rows,
      following: followingRes.rows
    });
  } catch (err) {
    console.error('Stats fetch error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/connections/request — Send connection request
app.post('/api/connections/request', authenticateToken, async (req, res) => {
  const senderId = req.user.user_id;
  const { receiver_id } = req.body;
  if (!receiver_id) {
    return res.status(400).json({ error: 'receiver_id is required' });
  }
  if (senderId === receiver_id) {
    return res.status(400).json({ error: 'Cannot connect with yourself' });
  }

  try {
    const existing = await db.query(
      `SELECT * FROM connections 
       WHERE (user_id_a = $1 AND user_id_b = $2)
          OR (user_id_a = $2 AND user_id_b = $1)`,
      [senderId, receiver_id]
    );

    if (existing.rows.length > 0) {
      const conn = existing.rows[0];
      if (conn.status === 'Matched') {
        return res.json({ status: 'Matched', message: 'Already connected' });
      }
      if (conn.user_id_a === senderId) {
        return res.json({ status: 'Pending', message: 'Request already sent' });
      }
      // If we got a request from them, and we now connect, approval match!
      await db.query(
        `UPDATE connections SET status = 'Matched' WHERE connection_id = $1`,
        [conn.connection_id]
      );
      
      await db.query(
        `INSERT INTO notifications (user_id, sender_id, message)
         VALUES ($1, $2, $3)`,
         [receiver_id, senderId, `${req.user.username} accepted your connection request`]
      );

      return res.json({ status: 'Matched', message: 'Connection matched' });
    }

    await db.query(
      `INSERT INTO connections (user_id_a, user_id_b, status)
       VALUES ($1, $2, 'Pending')`,
      [senderId, receiver_id]
    );

    res.json({ status: 'Pending', message: 'Request sent' });
  } catch (err) {
    console.error('Connection request error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/connections/incoming — Fetch incoming requests
app.get('/api/connections/incoming', authenticateToken, async (req, res) => {
  try {
    const result = await db.query(
      `SELECT c.connection_id, u.user_id, u.username, u.profile_photo_url 
       FROM connections c
       JOIN users u ON c.user_id_a = u.user_id
       WHERE c.user_id_b = $1 AND c.status = 'Pending'`,
      [req.user.user_id]
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Incoming requests error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/connections/friends — Fetch active friends list
app.get('/api/connections/friends', authenticateToken, async (req, res) => {
  try {
    const result = await db.query(
      `SELECT u.user_id, u.username, u.profile_photo_url 
       FROM connections c
       JOIN users u ON (c.user_id_a = u.user_id OR c.user_id_b = u.user_id)
       WHERE (c.user_id_a = $1 OR c.user_id_b = $1) 
         AND c.status = 'Matched'
         AND u.user_id != $1`,
      [req.user.user_id]
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Friends list fetch error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/connections/accept — Accept connection request
app.put('/api/connections/accept', authenticateToken, async (req, res) => {
  const receiverId = req.user.user_id;
  const { sender_id } = req.body;
  if (!sender_id) {
    return res.status(400).json({ error: 'sender_id is required' });
  }
  try {
    const updateRes = await db.query(
      `UPDATE connections 
       SET status = 'Matched' 
       WHERE user_id_a = $1 AND user_id_b = $2 AND status = 'Pending'
       RETURNING *`,
      [sender_id, receiverId]
    );
    if (updateRes.rows.length === 0) {
      return res.status(404).json({ error: 'Pending request not found' });
    }

    await db.query(
      `INSERT INTO notifications (user_id, sender_id, message)
       VALUES ($1, $2, $3)`,
      [sender_id, receiverId, `${req.user.username} accepted your connection request`]
    );

    res.json({ status: 'Matched', message: 'Connection request accepted' });
  } catch (err) {
    console.error('Accept connection error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// DELETE /api/connections/request/:targetId — Decline or cancel connection
app.delete('/api/connections/request/:targetId', authenticateToken, async (req, res) => {
  const userId = req.user.user_id;
  const targetId = req.params.targetId;
  try {
    await db.query(
      `DELETE FROM connections 
       WHERE (user_id_a = $1 AND user_id_b = $2)
          OR (user_id_a = $2 AND user_id_b = $1)`,
      [userId, targetId]
    );
    res.json({ status: 'deleted', message: 'Connection removed/declined' });
  } catch (err) {
    console.error('Decline connection error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/notifications — Fetch user alerts
app.get('/api/notifications', authenticateToken, async (req, res) => {
  try {
    const result = await db.query(
      `SELECT n.notification_id, n.sender_id, n.message, n.is_read, n.created_at, u.username, u.profile_photo_url 
       FROM notifications n
       JOIN users u ON n.sender_id = u.user_id
       WHERE n.user_id = $1
       ORDER BY n.created_at DESC`,
      [req.user.user_id]
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Fetch notifications error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// PUT /api/notifications/:id/read — Mark alert as read
app.put('/api/notifications/:id/read', authenticateToken, async (req, res) => {
  try {
    await db.query(
      `UPDATE notifications SET is_read = TRUE 
       WHERE notification_id = $1 AND user_id = $2`,
      [req.params.id, req.user.user_id]
    );
    res.json({ status: 'marked as read' });
  } catch (err) {
    console.error('Mark notification read error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/posts — Create a post
app.post('/api/posts', authenticateToken, async (req, res) => {
  const { photo_url, caption } = req.body;
  if (!photo_url) {
    return res.status(400).json({ error: 'photo_url is required' });
  }
  try {
    const result = await db.query(
      `INSERT INTO posts (user_id, photo_url, caption)
       VALUES ($1, $2, $3)
       RETURNING *`,
      [req.user.user_id, photo_url, caption]
    );
    const post = result.rows[0];

    // AI Tag extraction from caption
    const tags = await extractTags(caption || '', req.user.username);
    
    // Save to post_tags and upsert to user's echo_tags
    if (tags && tags.length > 0) {
      for (const tag of tags) {
        await db.query(
          `INSERT INTO post_tags (post_id, tag_name)
           VALUES ($1, $2)
           ON CONFLICT (post_id, tag_name) DO NOTHING`,
          [post.post_id, tag]
        );

        await db.query(
          `INSERT INTO echo_tags (user_id, tag_name, intent_score)
           VALUES ($1, $2, 10)
           ON CONFLICT (user_id, tag_name) DO UPDATE SET
             intent_score = echo_tags.intent_score + 10,
             last_updated = CURRENT_TIMESTAMP`,
          [req.user.user_id, tag]
        );
      }
    }

    // Attach tags to returned object for frontend feedback
    post.tags = tags || [];
    
    res.json(post);
  } catch (err) {
    console.error('Create post error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/posts/feed — Fetch discovery vibe post feed
app.get('/api/posts/feed', authenticateToken, async (req, res) => {
  const userId = req.user.user_id;
  try {
    const query = `
      WITH my_tags AS (
        SELECT tag_name, intent_score FROM echo_tags WHERE user_id = $1
      ),
      post_overlap AS (
        SELECT pt.post_id, SUM(COALESCE(mt.intent_score, 0)) as vibe_compatibility
        FROM post_tags pt
        LEFT JOIN my_tags mt ON pt.tag_name = mt.tag_name
        GROUP BY pt.post_id
      )
      SELECT 
        p.post_id, p.photo_url, p.caption, p.created_at,
        u.user_id as creator_id, u.username as creator_username, u.profile_photo_url as creator_photo_url,
        COALESCE(po.vibe_compatibility, 0) as compatibility_score,
        (SELECT COUNT(*) FROM likes WHERE post_id = p.post_id) as likes_count,
        (SELECT COUNT(*) FROM comments WHERE post_id = p.post_id) as comments_count,
        EXISTS(SELECT 1 FROM likes WHERE post_id = p.post_id AND user_id = $1) as has_liked,
        COALESCE(
          (SELECT json_agg(tag_name) FROM post_tags WHERE post_id = p.post_id),
          '[]'::json
        ) as tags
      FROM posts p
      JOIN users u ON p.user_id = u.user_id
      LEFT JOIN post_overlap po ON p.post_id = po.post_id
      WHERE p.user_id != $1
        AND (u.privacy_level = 'Public' OR EXISTS(
          SELECT 1 FROM connections c 
          WHERE ((c.user_id_a = $1 AND c.user_id_b = p.user_id) OR (c.user_id_a = p.user_id AND c.user_id_b = $1))
            AND c.status = 'Matched'
        ))
      ORDER BY compatibility_score DESC, p.created_at DESC
      LIMIT 50;
    `;
    const result = await db.query(query, [userId]);
    res.json(result.rows);
  } catch (err) {
    console.error('Fetch post feed error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/posts/:userId — Fetch posts (verifies friendship status if target is FriendsOnly)
app.get('/api/posts/:userId', authenticateToken, async (req, res) => {
  const requesterId = req.user.user_id;
  const targetUserId = req.params.userId;
  try {
    const targetRes = await db.query('SELECT privacy_level FROM users WHERE user_id = $1', [targetUserId]);
    if (targetRes.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }
    const targetUser = targetRes.rows[0];

    if (targetUser.privacy_level === 'FriendsOnly' && requesterId !== targetUserId) {
      const connRes = await db.query(
        `SELECT status FROM connections 
         WHERE ((user_id_a = $1 AND user_id_b = $2)
            OR (user_id_a = $2 AND user_id_b = $1))
           AND status = 'Matched'`,
        [requesterId, targetUserId]
      );
      if (connRes.rows.length === 0) {
        return res.status(403).json({ error: 'Private Profile. Add connection to view posts.' });
      }
    }

    const postsRes = await db.query(
      `SELECT p.post_id, p.photo_url, p.caption, p.created_at,
         (SELECT COUNT(*) FROM likes WHERE post_id = p.post_id) as likes_count,
         (SELECT COUNT(*) FROM comments WHERE post_id = p.post_id) as comments_count,
         EXISTS(SELECT 1 FROM likes WHERE post_id = p.post_id AND user_id = $1) as has_liked
       FROM posts p
       WHERE p.user_id = $2
       ORDER BY p.created_at DESC`,
      [requesterId, targetUserId]
    );

    res.json(postsRes.rows);
  } catch (err) {
    console.error('Fetch posts error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/posts/:postId/like — Toggle post like
app.post('/api/posts/:postId/like', authenticateToken, async (req, res) => {
  const userId = req.user.user_id;
  const postId = req.params.postId;
  try {
    const existing = await db.query('SELECT * FROM likes WHERE post_id = $1 AND user_id = $2', [postId, userId]);
    if (existing.rows.length > 0) {
      await db.query('DELETE FROM likes WHERE post_id = $1 AND user_id = $2', [postId, userId]);
      return res.json({ status: 'unliked' });
    } else {
      await db.query('INSERT INTO likes (post_id, user_id) VALUES ($1, $2)', [postId, userId]);

      // Dynamic Interest Sync: Fetch post tags and upsert into liking user's echo_tags
      const postTagsRes = await db.query('SELECT tag_name FROM post_tags WHERE post_id = $1', [postId]);
      if (postTagsRes.rows.length > 0) {
        for (const row of postTagsRes.rows) {
          await db.query(
            `INSERT INTO echo_tags (user_id, tag_name, intent_score)
             VALUES ($1, $2, 10)
             ON CONFLICT (user_id, tag_name) DO UPDATE SET
               intent_score = echo_tags.intent_score + 5,
               last_updated = CURRENT_TIMESTAMP`,
            [userId, row.tag_name]
          );
        }
      }

      return res.json({ status: 'liked' });
    }
  } catch (err) {
    console.error('Like toggle error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/posts/:postId/comments — Comment on a post
app.post('/api/posts/:postId/comments', authenticateToken, async (req, res) => {
  const userId = req.user.user_id;
  const postId = req.params.postId;
  const { comment_text } = req.body;
  if (!comment_text || !comment_text.trim()) {
    return res.status(400).json({ error: 'comment_text is required' });
  }
  try {
    const result = await db.query(
      `INSERT INTO comments (post_id, user_id, comment_text)
       VALUES ($1, $2, $3)
       RETURNING comment_id, post_id, user_id, comment_text, created_at`,
      [postId, userId, comment_text.trim()]
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error('Add comment error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/posts/:postId/comments — Get comments list
app.get('/api/posts/:postId/comments', authenticateToken, async (req, res) => {
  try {
    const result = await db.query(
      `SELECT c.comment_id, c.comment_text, c.created_at, u.username, u.profile_photo_url 
       FROM comments c
       JOIN users u ON c.user_id = u.user_id
       WHERE c.post_id = $1
       ORDER BY c.created_at ASC`,
      [req.params.postId]
    );
    res.json(result.rows);
  } catch (err) {
    console.error('Fetch comments error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// ============================================
// Socket.io Setup & Live Chat
// ============================================

// Helper to manually parse cookies in socket handshakes
const parseCookies = (str) => {
  if (!str) return {};
  return str.split(';').reduce((res, c) => {
    const [key, val] = c.split('=').map(v => v.trim());
    if (key && val) res[key] = decodeURIComponent(val);
    return res;
  }, {});
};

// Helper: Get private room name for two users
function getRoomName(userId1, userId2) {
  return [userId1, userId2].sort().join('_');
}

io.use((socket, next) => {
  let token = null;

  // 1. Check cookies in handshake headers
  const cookieHeader = socket.handshake.headers.cookie;
  if (cookieHeader) {
    const cookies = parseCookies(cookieHeader);
    token = cookies.echo_jwt;
  }

  // 2. Check auth token fallback option
  if (!token && socket.handshake.auth && socket.handshake.auth.token) {
    token = socket.handshake.auth.token;
  }

  if (!token) {
    return next(new Error('Authentication error: No token provided'));
  }

  jwt.verify(token, JWT_SECRET, (err, decoded) => {
    if (err) return next(new Error('Authentication error: Invalid token'));
    socket.user = decoded;
    next();
  });
});

io.on('connection', (socket) => {
  console.log(`🔌 User connected to socket: ${socket.user.username} (${socket.user.user_id})`);

  socket.on('join_room', ({ recipientId }) => {
    if (!recipientId) return;
    const roomName = getRoomName(socket.user.user_id, recipientId);
    socket.join(roomName);
    console.log(`👥 ${socket.user.username} joined room: ${roomName}`);
  });

  socket.on('send_message', async ({ recipientId, messageText }) => {
    if (!recipientId || !messageText || !messageText.trim()) return;
    const roomName = getRoomName(socket.user.user_id, recipientId);
    const trimmedMessage = messageText.trim();

    try {
      // 1. Persist the message to PostgreSQL
      const insertQuery = `
        INSERT INTO messages (sender_id, receiver_id, message_text)
        VALUES ($1, $2, $3)
        RETURNING message_id, sender_id, receiver_id, message_text, created_at;
      `;
      const result = await db.query(insertQuery, [socket.user.user_id, recipientId, trimmedMessage]);
      const savedMessage = result.rows[0];

      // 2. Emit the message to the room (both sender and recipient)
      io.to(roomName).emit('receive_message', savedMessage);

      console.log(`💬 Message sent in room ${roomName} from ${socket.user.username}`);
    } catch (err) {
      console.error('Error saving message:', err.message);
      socket.emit('message_error', { error: 'Failed to send message' });
    }
  });

  socket.on('disconnect', () => {
    console.log(`🔌 User disconnected: ${socket.user.username}`);
  });
});

const initializeDatabase = require('./init_db');
const PORT = process.env.PORT || 3000;
server.listen(PORT, async () => {
  console.log(`Echo Backend listening on port ${PORT}`);
  try {
    await initializeDatabase();
  } catch (err) {
    console.error('Auto-migration failed on boot:', err.message);
  }
});
