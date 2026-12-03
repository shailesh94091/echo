// ==============================================
// workers/bridge_sync.js — Autonomous Social Intent Sync Worker
// ==============================================
// This worker is the "brain" of the Bridge.
// It periodically scans all connected social accounts, fetches
// the user's recent activity (likes, saves, posts), extracts
// interest tags, and upserts them into the echo_tags table.
//
// Run: node workers/bridge_sync.js
// In production: use PM2, systemd, or a cron job.

const db = require('../db');
const axios = require('axios');
const { decrypt, encrypt } = require('../config/crypto');
require('dotenv').config();

// -----------------------------------------------
// Configuration
// -----------------------------------------------
const SYNC_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes
const STALE_THRESHOLD_HOURS = 4; // Re-sync accounts not synced in 4+ hours

// -----------------------------------------------
// Tag Extraction Engine (Local — No LLM Required)
// -----------------------------------------------
// -----------------------------------------------
// Tag Extraction Engine (LLM with Local Fallback)
// -----------------------------------------------

/**
 * Call Gemini API to analyze post metadata and extract structured vibe tags.
 * Falls back to local heuristic extraction if GEMINI_API_KEY is not defined.
 */
async function extractTagsWithLLM(textContent, creatorHandle) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return fallbackLocalTagging(textContent, creatorHandle);
  }

  try {
    const prompt = `
You are an expert AI agent analyzing social media reels, videos, and posts to extract aesthetic preferences and metadata for matching people with similar vibes.

Analyze this social media post content:
Text Content: "${textContent.replace(/"/g, '\\"')}"
Creator Handle: "${creatorHandle || 'Unknown'}"

Based on the content, select exactly ONE option for each of the following lists:

Curated Niches:
- MinimalistDesign
- LoFiMusic
- CoffeeArt
- OrganicLiving
- TechHardware
- GenerativeArt
- CoastalAesthetic
- SolarSerenity

Curated Typography Styles:
- EditorialSerif
- BrutalistSans
- NeonCyber
- HandWritten
- RetroScript
- BoldIndustrial

Curated Video Formats:
- CinematicVlog
- SatisfyingASMR
- Tutorial
- TalkingHead
- CreativeProcess

Return your analysis strictly as a JSON object with this exact shape:
{
  "niche": "selected niche or 'None'",
  "typography": "selected typography style or 'None'",
  "videoType": "selected video format or 'None'",
  "creator": "creator handle (starting with @, e.g., @suncurator) or 'None'"
}
`;

    const response = await axios.post(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent',
      {
        contents: [
          {
            parts: [
              {
                text: prompt
              }
            ]
          }
        ],
        generationConfig: {
          responseMimeType: "application/json"
        }
      },
      {
        headers: {
          'Content-Type': 'application/json',
          'X-goog-api-key': apiKey
        },
        timeout: 20000 // 20s timeout to prevent sporadic timeouts
      }
    );

    const jsonText = response.data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!jsonText) throw new Error('Empty model response');

    const result = JSON.parse(jsonText.trim());
    const tags = [];
    if (result.niche && result.niche !== 'None') tags.push(`Niche:${result.niche}`);
    if (result.typography && result.typography !== 'None') tags.push(`Typography:${result.typography}`);
    if (result.videoType && result.videoType !== 'None') tags.push(`VideoType:${result.videoType}`);
    if (result.creator && result.creator !== 'None') {
      const handle = result.creator.startsWith('@') ? result.creator : `@${result.creator}`;
      tags.push(`Creator:${handle}`);
    }
    return tags;
  } catch (err) {
    console.error('  ⚠️  Gemini LLM Sync error, falling back to local extractor:', err.message);
    return fallbackLocalTagging(textContent, creatorHandle);
  }
}

/**
 * Heuristic tag extraction fallback
 */
function fallbackLocalTagging(textContent, creatorHandle) {
  const tags = [];
  const lowerText = textContent ? textContent.toLowerCase() : '';

  // Local rule-based fallback for Niches
  if (lowerText.includes('minimal') || lowerText.includes('clean') || lowerText.includes('interior')) {
    tags.push('Niche:MinimalistDesign');
  } else if (lowerText.includes('lofi') || lowerText.includes('relax') || lowerText.includes('beat')) {
    tags.push('Niche:LoFiMusic');
  } else if (lowerText.includes('coffee') || lowerText.includes('espresso') || lowerText.includes('cafe')) {
    tags.push('Niche:CoffeeArt');
  } else if (lowerText.includes('plant') || lowerText.includes('garden') || lowerText.includes('sustain')) {
    tags.push('Niche:OrganicLiving');
  } else if (lowerText.includes('keyboard') || lowerText.includes('desk') || lowerText.includes('tech')) {
    tags.push('Niche:TechHardware');
  } else if (lowerText.includes('art') || lowerText.includes('generative') || lowerText.includes('creative')) {
    tags.push('Niche:GenerativeArt');
  } else {
    tags.push('Niche:SolarSerenity'); // Default
  }

  // Local fallback for Typography
  if (lowerText.includes('serif') || lowerText.includes('editorial') || lowerText.includes('magazine')) {
    tags.push('Typography:EditorialSerif');
  } else if (lowerText.includes('brutalist') || lowerText.includes('sans') || lowerText.includes('bold')) {
    tags.push('Typography:BrutalistSans');
  } else if (lowerText.includes('cyber') || lowerText.includes('neon') || lowerText.includes('glow')) {
    tags.push('Typography:NeonCyber');
  } else {
    tags.push('Typography:BrutalistSans'); // Default
  }

  // Local fallback for VideoType
  if (lowerText.includes('vlog') || lowerText.includes('day in') || lowerText.includes('cinematic')) {
    tags.push('VideoType:CinematicVlog');
  } else if (lowerText.includes('asmr') || lowerText.includes('satisfying') || lowerText.includes('sound')) {
    tags.push('VideoType:SatisfyingASMR');
  } else if (lowerText.includes('how') || lowerText.includes('tutorial') || lowerText.includes('learn')) {
    tags.push('VideoType:Tutorial');
  } else {
    tags.push('VideoType:CreativeProcess'); // Default
  }

  // Local fallback for Creator
  if (creatorHandle) {
    const handle = creatorHandle.startsWith('@') ? creatorHandle : `@${creatorHandle}`;
    tags.push(`Creator:${handle}`);
  }

  return tags;
}

// -----------------------------------------------
// Platform Fetchers
// -----------------------------------------------

/**
 * Instagram media fetcher
 */
async function fetchInstagramActivity(accessToken) {
  try {
    const response = await axios.get(
      `https://graph.instagram.com/v21.0/me/media?fields=caption,timestamp,media_type,username&limit=25&access_token=${accessToken}`
    );
    const posts = response.data?.data || [];
    const tagsSet = new Set();
    for (const post of posts) {
      const extracted = await extractTagsWithLLM(post.caption || '', post.username || '');
      extracted.forEach(t => tagsSet.add(t));
    }
    return {
      raw_items: posts.length,
      tags: Array.from(tagsSet),
      source: 'instagram',
    };
  } catch (err) {
    console.error(`  ⚠️  Instagram fetch error: ${err.response?.status || err.message}`);
    return { raw_items: 0, tags: [], source: 'instagram', error: err.message };
  }
}

/**
 * TikTok video list fetcher
 */
async function fetchTikTokActivity(accessToken) {
  try {
    const response = await axios.post(
      'https://open.tiktokapis.com/v2/video/list/?fields=title,video_description,create_time,username',
      { max_count: 20 },
      { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' } }
    );
    const videos = response.data?.data?.videos || [];
    const tagsSet = new Set();
    for (const video of videos) {
      const text = `${video.title || ''} ${video.video_description || ''}`;
      const extracted = await extractTagsWithLLM(text, video.username || '');
      extracted.forEach(t => tagsSet.add(t));
    }
    return {
      raw_items: videos.length,
      tags: Array.from(tagsSet),
      source: 'tiktok',
    };
  } catch (err) {
    console.error(`  ⚠️  TikTok fetch error: ${err.response?.status || err.message}`);
    return { raw_items: 0, tags: [], source: 'tiktok', error: err.message };
  }
}

/**
 * Twitter/X liked tweets fetcher
 */
async function fetchTwitterActivity(accessToken, providerUid) {
  try {
    const response = await axios.get(
      `https://api.x.com/2/users/${providerUid}/liked_tweets?max_results=25&tweet.fields=text,entities,author_id&expansions=author_id&user.fields=username`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );
    const tweets = response.data?.data || [];
    const users = response.data?.includes?.users || [];
    const usersMap = new Map(users.map(u => [u.id, u.username]));

    const tagsSet = new Set();
    for (const tweet of tweets) {
      const authorUsername = usersMap.get(tweet.author_id) || '';
      const extracted = await extractTagsWithLLM(tweet.text || '', authorUsername);
      extracted.forEach(t => tagsSet.add(t));
    }
    return {
      raw_items: tweets.length,
      tags: Array.from(tagsSet),
      source: 'twitter',
    };
  } catch (err) {
    console.error(`  ⚠️  Twitter fetch error: ${err.response?.status || err.message}`);
    return { raw_items: 0, tags: [], source: 'twitter', error: err.message };
  }
}

// -----------------------------------------------
// Proactive OAuth Token Refresh and Rotation (RTR)
// -----------------------------------------------
async function checkAndRefreshOAuthToken(account) {
  const { account_id, provider, refresh_token, expires_at } = account;
  
  // Proactively refresh if the token expires in the next 10 minutes (or is already expired)
  const isNearExpiration = expires_at && (new Date(expires_at) < new Date(Date.now() + 10 * 60 * 1000));
  if (!isNearExpiration) {
    return account.access_token; // Already fresh
  }

  const decryptedRefreshToken = decrypt(refresh_token);
  const decryptedAccessToken = decrypt(account.access_token);
  
  if (!decryptedRefreshToken && provider !== 'instagram') {
    console.log(`  ⚠️  Cannot refresh ${provider} for account ${account_id.substring(0, 8)}: missing refresh token`);
    return account.access_token;
  }

  console.log(`  🔄 Proactively rotating OAuth token for ${provider} (expired/expiring soon)...`);
  try {
    let newAccessToken = null;
    let newRefreshToken = null;
    let expiresIn = null;

    if (provider === 'instagram') {
      // Instagram refreshes using the current access token
      const response = await axios.get(
        `https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${decryptedAccessToken}`
      );
      newAccessToken = response.data.access_token;
      expiresIn = response.data.expires_in;
    } else if (provider === 'tiktok') {
      const response = await axios.post(
        'https://open.tiktokapis.com/v2/oauth/token/',
        new URLSearchParams({
          client_key: process.env.TIKTOK_CLIENT_KEY,
          client_secret: process.env.TIKTOK_CLIENT_SECRET,
          grant_type: 'refresh_token',
          refresh_token: decryptedRefreshToken
        }).toString(),
        { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
      );
      newAccessToken = response.data.access_token;
      newRefreshToken = response.data.refresh_token;
      expiresIn = response.data.expires_in;
    } else if (provider === 'twitter') {
      const basicAuth = Buffer.from(`${process.env.TWITTER_CLIENT_ID}:${process.env.TWITTER_CLIENT_SECRET}`).toString('base64');
      const response = await axios.post(
        'https://api.x.com/2/oauth2/token',
        new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: decryptedRefreshToken
        }).toString(),
        {
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'Authorization': `Basic ${basicAuth}`
          }
        }
      );
      newAccessToken = response.data.access_token;
      newRefreshToken = response.data.refresh_token;
      expiresIn = response.data.expires_in;
    }

    if (newAccessToken) {
      const encryptedNewAccessToken = encrypt(newAccessToken);
      const encryptedNewRefreshToken = newRefreshToken ? encrypt(newRefreshToken) : refresh_token;
      const newExpiresAt = expiresIn ? new Date(Date.now() + expiresIn * 1000) : null;

      await db.query(
        `UPDATE social_accounts 
         SET access_token = $1, refresh_token = $2, expires_at = $3, updated_at = CURRENT_TIMESTAMP
         WHERE account_id = $4`,
        [encryptedNewAccessToken, encryptedNewRefreshToken, newExpiresAt, account_id]
      );
      console.log(`  ✅ Successfully rotated OAuth credentials for ${provider}`);
      return encryptedNewAccessToken;
    }
  } catch (err) {
    console.error(`  ❌ Failed to rotate ${provider} credentials:`, err.response?.data || err.message);
  }

  return account.access_token; // Fallback to old token if request fails
}

// -----------------------------------------------
// Core Sync Logic
// -----------------------------------------------
async function syncAccount(account) {
  const { account_id, user_id, provider, provider_uid } = account;
  console.log(`  🔄 Syncing ${provider} for user ${user_id.substring(0, 8)}...`);

  // 1. Proactively verify and rotate token if expired
  const activeEncryptedAccessToken = await checkAndRefreshOAuthToken(account);
  const decryptedAccessToken = decrypt(activeEncryptedAccessToken);

  if (!decryptedAccessToken) {
    console.log(`  ⚠️  Cannot sync: Access token decryption failed or empty.`);
    return;
  }

  let result;
  switch (provider) {
    case 'instagram':
      result = await fetchInstagramActivity(decryptedAccessToken);
      break;
    case 'tiktok':
      result = await fetchTikTokActivity(decryptedAccessToken);
      break;
    case 'twitter':
      result = await fetchTwitterActivity(decryptedAccessToken, provider_uid);
      break;
    default:
      console.log(`  ❓ Unknown provider: ${provider}`);
      return;
  }

  if (result.error) {
    console.log(`  ⚠️  Sync failed for ${provider}: ${result.error}`);
    return;
  }

  console.log(`  📊 Fetched ${result.raw_items} items, extracted ${result.tags.length} tags: [${result.tags.join(', ')}]`);

  // Upsert each extracted tag into the echo_tags table
  for (const tag of result.tags) {
    await db.query(
      `INSERT INTO echo_tags (user_id, tag_name, intent_score)
       VALUES ($1, $2, 10)
       ON CONFLICT (user_id, tag_name) DO UPDATE SET
         intent_score = echo_tags.intent_score + 5,
         last_updated = CURRENT_TIMESTAMP`,
      [user_id, tag]
    );
  }

  // Log a telemetry event for each tag
  for (const tag of result.tags) {
    await db.query(
      `INSERT INTO interaction_events (user_id, event_type, social_source, content_tag)
       VALUES ($1, $2, $3, $4)`,
      [user_id, 'AutoSync', provider, tag]
    );
  }

  // Update last_synced_at timestamp
  await db.query(
    'UPDATE social_accounts SET last_synced_at = CURRENT_TIMESTAMP WHERE account_id = $1',
    [account_id]
  );

  console.log(`  ✅ ${provider} sync complete. ${result.tags.length} tags upserted.`);
}

// -----------------------------------------------
// Main Sync Loop
// -----------------------------------------------
async function runSyncCycle() {
  console.log('\n🌉 Bridge Sync Cycle Starting...');
  console.log(`   Timestamp: ${new Date().toISOString()}`);

  try {
    const staleAccounts = await db.query(
      `SELECT * FROM social_accounts
       WHERE last_synced_at IS NULL
          OR last_synced_at < NOW() - INTERVAL '${STALE_THRESHOLD_HOURS} hours'
       ORDER BY last_synced_at ASC NULLS FIRST
       LIMIT 50`
    );

    if (staleAccounts.rows.length === 0) {
      console.log('   No accounts due for sync. All gates are current.');
      return;
    }

    console.log(`   Found ${staleAccounts.rows.length} account(s) due for sync.\n`);

    for (const account of staleAccounts.rows) {
      await syncAccount(account);
    }

    console.log('\n🌉 Bridge Sync Cycle Complete.\n');
  } catch (err) {
    console.error('❌ Bridge Sync Cycle Error:', err);
  }
}

// -----------------------------------------------
// Entry Point
// -----------------------------------------------
if (require.main === module) {
  console.log('═══════════════════════════════════════');
  console.log('  🌉  Echo Bridge Sync Worker (Hardened)');
  console.log(`  Interval: ${SYNC_INTERVAL_MS / 1000 / 60} minutes`);
  console.log(`  Stale threshold: ${STALE_THRESHOLD_HOURS} hours`);
  console.log('═══════════════════════════════════════');

  runSyncCycle();
  setInterval(runSyncCycle, SYNC_INTERVAL_MS);
}

module.exports = { runSyncCycle, syncAccount, extractTags: extractTagsWithLLM };
