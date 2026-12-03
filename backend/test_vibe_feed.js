const axios = require('axios');
require('dotenv').config();

const BASE_URL = 'http://localhost:3000/api';

const runVibeFeedTests = async () => {
  try {
    console.log('═══════════════════════════════════════════════════');
    console.log('       ECHO VIBE FEED & DYNAMIC INTEREST TEST SUITE ');
    console.log('═══════════════════════════════════════════════════');

    const timestamp = Date.now();
    const usernameA = 'usera_' + timestamp;
    const usernameB = 'userb_' + timestamp;

    // 1. Register User A & User B
    console.log('\n[1/7] Registering Test Users A and B...');
    const userARes = await axios.post(`${BASE_URL}/auth/register`, {
      username: usernameA,
      email: `${usernameA}@echo.io`,
      password: 'password123'
    });
    const userA = userARes.data;
    console.log(`  - User A Registered: ${usernameA} (${userA.user_id})`);

    const userBRes = await axios.post(`${BASE_URL}/auth/register`, {
      username: usernameB,
      email: `${usernameB}@echo.io`,
      password: 'password123'
    });
    const userB = userBRes.data;
    console.log(`  - User B Registered: ${usernameB} (${userB.user_id})`);

    // 2. User B creates a post with caption designed to trigger tags
    console.log('\n[2/7] User B creating a post with a lofi minimalist design caption...');
    const postRes = await axios.post(`${BASE_URL}/posts`, {
      photo_url: 'https://images.unsplash.com/photo-1439405326854-014607f694d7',
      caption: 'Loving this new minimalist design and clean interior coffee space. #minimalism'
    }, {
      headers: { Authorization: `Bearer ${userB.token}` }
    });
    const post = postRes.data;
    console.log(`  - Post created with ID: ${post.post_id}`);
    console.log(`  - Extracted tags from LLM:`, post.tags);

    // 3. Verify tags are stored in post_tags table
    console.log('\n[3/7] Verifying post tags in DB...');
    const db = require('./db');
    const postTagsRes = await db.query('SELECT tag_name FROM post_tags WHERE post_id = $1', [post.post_id]);
    const tagsInDb = postTagsRes.rows.map(r => r.tag_name);
    console.log('  - Tags stored in DB:', tagsInDb);
    if (tagsInDb.length > 0) {
      console.log('  ✅ Database post_tags verification passed!');
    } else {
      throw new Error('No tags found in post_tags table.');
    }

    // 4. Fetch User A's discovery feed (should return User B's post)
    console.log('\n[4/7] Fetching User A discovery vibe feed...');
    const feedRes = await axios.get(`${BASE_URL}/posts/feed`, {
      headers: { Authorization: `Bearer ${userA.token}` }
    });
    const feedPosts = feedRes.data;
    console.log(`  - Feed post count: ${feedPosts.length}`);
    const foundPost = feedPosts.find(p => p.post_id === post.post_id);
    if (foundPost) {
      console.log('  ✅ Found User B post in User A discovery feed!');
      console.log('  - Creator:', foundPost.creator_username);
      console.log('  - Initial Vibe Resonance Score:', foundPost.compatibility_score);
    } else {
      throw new Error('User B post not found in User A discovery feed.');
    }

    // 5. User A likes User B's post to sync interests
    console.log('\n[5/7] User A likes User B\'s post to synchronize vibes...');
    const likeRes = await axios.post(`${BASE_URL}/posts/${post.post_id}/like`, {}, {
      headers: { Authorization: `Bearer ${userA.token}` }
    });
    console.log('  - Like Toggle Response:', likeRes.data);

    // 6. Verify User A's echo_tags table is dynamically synchronized
    console.log('\n[6/7] Verifying User A\'s Echo Cloud (echo_tags) for synchronized vibes...');
    const userATagsRes = await db.query('SELECT tag_name, intent_score FROM echo_tags WHERE user_id = $1', [userA.user_id]);
    console.log('  - User A\'s new tags:', userATagsRes.rows);
    
    // Check if at least one of the post tags was synced into User A's echo_tags
    const hasSyncedTag = userATagsRes.rows.some(row => tagsInDb.includes(row.tag_name));
    if (hasSyncedTag) {
      console.log('  ✅ Dynamic Interest Sync verified successfully! User A has synchronized vibes.');
    } else {
      throw new Error('Vibe sync failed. User A did not inherit post tags.');
    }

    // 7. Cleanup database records
    console.log('\n[7/7] Cleaning up database records...');
    await db.query('DELETE FROM users WHERE user_id IN ($1, $2)', [userA.user_id, userB.user_id]);
    console.log('  - Test records cleaned up.');

    console.log('\n═══════════════════════════════════════════════════');
    console.log('       ALL VIBE FEED AND INTEREST SYNC TESTS PASSED ');
    console.log('═══════════════════════════════════════════════════\n');

  } catch (err) {
    console.error('\n❌ Vibe Feed Test Suite FAILED:');
    console.error(err.response ? err.response.data : err.message);
    
    // Cleanup if IDs are set
    try {
      const db = require('./db');
      await db.query("DELETE FROM users WHERE username IN ('usera_test', 'userb_test')");
    } catch (e) {}
    
    process.exit(1);
  }
};

runVibeFeedTests().then(() => process.exit(0));
