const db = require('./db');

const initializeDatabase = async () => {
  try {
    const query = `
      -- 1. Users & Identity
      CREATE TABLE IF NOT EXISTS users (
          user_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          username VARCHAR(50) UNIQUE NOT NULL,
          email VARCHAR(150) UNIQUE NOT NULL,
          password_hash VARCHAR(255) NOT NULL,
          bio TEXT,
          profile_photo_url TEXT,
          privacy_level VARCHAR(20) DEFAULT 'Public', -- 'Public' or 'FriendsOnly'
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      -- Migration: Safely rename legacy vibe_tags table to echo_tags if it exists
      DO $$
      BEGIN
          IF EXISTS (SELECT FROM pg_tables WHERE schemaname = 'public' AND tablename = 'vibe_tags') THEN
              ALTER TABLE vibe_tags RENAME TO echo_tags;
              RAISE NOTICE 'Renamed table vibe_tags to echo_tags';
          END IF;
      END $$;

      -- Migration: Safely rename legacy vibe_tags unique index if it exists
      DO $$
      BEGIN
          IF EXISTS (SELECT FROM pg_indexes WHERE indexname = 'idx_vibe_tags_user_tag') THEN
              ALTER INDEX idx_vibe_tags_user_tag RENAME TO idx_echo_tags_user_tag;
              RAISE NOTICE 'Renamed index idx_vibe_tags_user_tag to idx_echo_tags_user_tag';
          END IF;
      END $$;

      -- 2. Echo Engine: Intent Tags (The "Echo Cloud")
      CREATE TABLE IF NOT EXISTS echo_tags (
          tag_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id UUID REFERENCES users(user_id) ON DELETE CASCADE,
          tag_name VARCHAR(50), -- e.g., 'GenerativeArt'
          intent_score INTEGER DEFAULT 0, -- Higher score = more interest
          last_updated TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      -- 3. Telemetry Log (The "Bridge" Data)
      CREATE TABLE IF NOT EXISTS interaction_events (
          event_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id UUID REFERENCES users(user_id) ON DELETE CASCADE,
          event_type VARCHAR(20), -- 'Like', 'Save', 'Search'
          social_source VARCHAR(20), -- 'TikTok', 'Instagram', 'Spotify'
          content_tag VARCHAR(50),
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      -- 4. Social Connections
      CREATE TABLE IF NOT EXISTS connections (
          connection_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id_a UUID REFERENCES users(user_id) ON DELETE CASCADE,
          user_id_b UUID REFERENCES users(user_id) ON DELETE CASCADE,
          status VARCHAR(20) DEFAULT 'Pending', -- 'Pending', 'Matched', 'Blocked'
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      -- 5. Social Accounts (Bridge OAuth Token Storage)
      CREATE TABLE IF NOT EXISTS social_accounts (
          account_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id UUID REFERENCES users(user_id) ON DELETE CASCADE,
          provider VARCHAR(20) NOT NULL,         -- 'instagram', 'tiktok', 'twitter'
          provider_uid VARCHAR(255) NOT NULL,     -- The user's ID on that platform
          access_token TEXT NOT NULL,
          refresh_token TEXT,
          token_scope TEXT,                       -- Scopes granted by the user
          expires_at TIMESTAMP WITH TIME ZONE,
          last_synced_at TIMESTAMP WITH TIME ZONE,
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(user_id, provider)
      );

      -- 6. Chat Messages (Real-time Messaging Storage)
      CREATE TABLE IF NOT EXISTS messages (
          message_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          sender_id UUID REFERENCES users(user_id) ON DELETE CASCADE,
          receiver_id UUID REFERENCES users(user_id) ON DELETE CASCADE,
          message_text TEXT NOT NULL,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      -- 7. Hashed Refresh Tokens (Session Hardening)
      CREATE TABLE IF NOT EXISTS refresh_tokens (
          token_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id UUID REFERENCES users(user_id) ON DELETE CASCADE,
          token_hash VARCHAR(64) UNIQUE NOT NULL,
          expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      -- 8. Notifications
      CREATE TABLE IF NOT EXISTS notifications (
          notification_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id UUID REFERENCES users(user_id) ON DELETE CASCADE,
          sender_id UUID REFERENCES users(user_id) ON DELETE CASCADE,
          message TEXT NOT NULL,
          is_read BOOLEAN DEFAULT FALSE,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      -- 9. Posts (Photos)
      CREATE TABLE IF NOT EXISTS posts (
          post_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id UUID REFERENCES users(user_id) ON DELETE CASCADE,
          photo_url TEXT NOT NULL,
          caption TEXT,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      -- 10. Post Likes
      CREATE TABLE IF NOT EXISTS likes (
          like_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          post_id UUID REFERENCES posts(post_id) ON DELETE CASCADE,
          user_id UUID REFERENCES users(user_id) ON DELETE CASCADE,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(post_id, user_id)
      );

      -- 11. Post Comments
      CREATE TABLE IF NOT EXISTS comments (
          comment_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          post_id UUID REFERENCES posts(post_id) ON DELETE CASCADE,
          user_id UUID REFERENCES users(user_id) ON DELETE CASCADE,
          comment_text TEXT NOT NULL,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
      );

      -- 12. Post Tags (AI Analysed tags)
      CREATE TABLE IF NOT EXISTS post_tags (
          post_tag_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          post_id UUID REFERENCES posts(post_id) ON DELETE CASCADE,
          tag_name VARCHAR(50) NOT NULL,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(post_id, tag_name)
      );

      -- Ensure echo_tags has a unique constraint for upsert logic
      CREATE UNIQUE INDEX IF NOT EXISTS idx_echo_tags_user_tag
          ON echo_tags (user_id, tag_name);
    `;

    await db.query(query);
    console.log("Database schema initialized successfully.");
  } catch (error) {
    console.error("Error initializing database schema:", error);
  }
};

if (require.main === module) {
  initializeDatabase().then(() => process.exit(0));
}

module.exports = initializeDatabase;
