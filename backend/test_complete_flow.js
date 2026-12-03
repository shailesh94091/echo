const axios = require('axios');
require('dotenv').config();

const BASE_URL = 'http://localhost:3000/api';

// Large sample Base64 image string (a 1x1 transparent pixel) to simulate local file upload
const SAMPLE_BASE64_IMAGE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const runCompleteFlowTests = async () => {
  try {
    console.log('═══════════════════════════════════════════════════');
    console.log('         ECHO COMPLETE SYSTEM FLOW TEST SUITE       ');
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

    // 2. Test User Search Endpoint
    console.log('\n[2/7] Testing User Search Endpoint...');
    // Search for User B using User A's credentials
    const searchRes = await axios.get(`${BASE_URL}/users/search?q=${usernameB}`, {
      headers: { Authorization: `Bearer ${userA.token}` }
    });
    console.log('  - Search query:', usernameB);
    console.log('  - Search response results count:', searchRes.data.length);
    if (searchRes.data.length > 0 && searchRes.data[0].user_id === userB.user_id) {
      console.log('  ✅ Search verification passed: found User B matching username!');
    } else {
      throw new Error('Search failed to return User B.');
    }

    // 3. Test Base64 Profile Picture Upload
    console.log('\n[3/7] Uploading local Base64 image as profile picture for User A...');
    const profilePhotoRes = await axios.put(`${BASE_URL}/users/profile-photo`, {
      profile_photo_url: SAMPLE_BASE64_IMAGE
    }, {
      headers: { Authorization: `Bearer ${userA.token}` }
    });
    console.log('  - Upload response status:', profilePhotoRes.data.status);
    
    // Fetch profile to verify base64 is saved
    const profileRes = await axios.get(`${BASE_URL}/users/me`, {
      headers: { Authorization: `Bearer ${userA.token}` }
    });
    if (profileRes.data.profile_photo_url === SAMPLE_BASE64_IMAGE) {
      console.log('  ✅ Profile picture Base64 upload verified successfully!');
    } else {
      throw new Error('Base64 profile picture did not match.');
    }

    // 4. Test Base64 Post/Photo creation
    console.log('\n[4/7] Creating new post with Base64 image data for User A...');
    const postRes = await axios.post(`${BASE_URL}/posts`, {
      photo_url: SAMPLE_BASE64_IMAGE,
      caption: 'Aesthetic sunrise snippet'
    }, {
      headers: { Authorization: `Bearer ${userA.token}` }
    });
    const createdPost = postRes.data;
    console.log('  - Post created successfully with ID:', createdPost.post_id);
    if (createdPost.photo_url === SAMPLE_BASE64_IMAGE) {
      console.log('  ✅ Post Base64 image payload verified successfully!');
    } else {
      throw new Error('Base64 post image did not match.');
    }

    // 5. Test Connection Request and Notification sender_id
    console.log('\n[5/7] Sending connection request User B -> User A...');
    await axios.post(`${BASE_URL}/connections/request`, {
      receiver_id: userA.user_id
    }, {
      headers: { Authorization: `Bearer ${userB.token}` }
    });
    
    console.log('  - User A accepts the connection request...');
    await axios.put(`${BASE_URL}/connections/accept`, {
      sender_id: userB.user_id
    }, {
      headers: { Authorization: `Bearer ${userA.token}` }
    });

    console.log('  - Checking notifications for User B to verify sender_id parameter...');
    const notifsRes = await axios.get(`${BASE_URL}/notifications`, {
      headers: { Authorization: `Bearer ${userB.token}` }
    });
    const targetNotif = notifsRes.data[0];
    console.log('  - Top notification message:', targetNotif.message);
    console.log('  - Notification sender_id:', targetNotif.sender_id);
    if (targetNotif.sender_id === userA.user_id) {
      console.log('  ✅ Notification sender_id verified successfully! Route navigation is safe.');
    } else {
      throw new Error('Notification sender_id missing or incorrect.');
    }

    // 6. Test Google Gemini AI Tag Extraction Worker module
    console.log('\n[6/7] Testing Live Google Gemini AI tag extraction worker module...');
    const { extractTags } = require('./workers/bridge_sync');
    
    if (!process.env.GEMINI_API_KEY) {
      console.log('  ⚠️  GEMINI_API_KEY is not defined in environment. Skipping live API call.');
    } else {
      console.log('  - Calling extractTags with real content using Gemini API key...');
      const sampleText = 'Enjoying a quiet minimalist coffee in a lofi workspace. #minimalism #lofi';
      const creatorHandle = 'sun_curator';
      
      const extractedTags = await extractTags(sampleText, creatorHandle);
      console.log('  - Live Extracted Tags from LLM:', extractedTags);
      
      if (extractedTags.length > 0) {
        console.log('  ✅ Live Gemini AI extraction test passed successfully!');
      } else {
        throw new Error('Gemini AI failed to return any tags.');
      }
    }

    // 7. Cleanup test users
    console.log('\n[7/7] Cleaning up database records...');
    const db = require('./db');
    await db.query('DELETE FROM users WHERE user_id IN ($1, $2)', [userA.user_id, userB.user_id]);
    console.log('  - Test records cleaned up.');

    console.log('\n═══════════════════════════════════════════════════');
    console.log('       ALL ECHO FLOW AND AI INTEGRATION TESTS PASSED ');
    console.log('═══════════════════════════════════════════════════\n');

  } catch (err) {
    console.error('\n❌ Complete Flow Test Suite FAILED:');
    console.error(err.response ? err.response.data : err.message);
    process.exit(1);
  }
};

runCompleteFlowTests().then(() => process.exit(0));
