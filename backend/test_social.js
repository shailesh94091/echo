const axios = require('axios');

const BASE_URL = 'http://localhost:3000/api';

const runSocialTests = async () => {
  try {
    console.log('--- Creating User A & User B ---');
    const timestamp = Date.now();
    const userARes = await axios.post(`${BASE_URL}/auth/register`, {
      username: 'usera_' + timestamp,
      email: `usera_${timestamp}@echo.io`,
      password: 'password123'
    });
    const userA = userARes.data;

    const userBRes = await axios.post(`${BASE_URL}/auth/register`, {
      username: 'userb_' + timestamp,
      email: `userb_${timestamp}@echo.io`,
      password: 'password123'
    });
    const userB = userBRes.data;

    console.log('User A ID:', userA.user_id);
    console.log('User B ID:', userB.user_id);

    console.log('\n--- 1. Testing Connection Request (User A -> User B) ---');
    const reqRes = await axios.post(`${BASE_URL}/connections/request`, {
      receiver_id: userB.user_id
    }, {
      headers: { Authorization: `Bearer ${userA.token}` }
    });
    console.log('Request Response:', reqRes.data);

    console.log('\n--- 2. Checking Incoming Requests on User B ---');
    const incomingRes = await axios.get(`${BASE_URL}/connections/incoming`, {
      headers: { Authorization: `Bearer ${userB.token}` }
    });
    console.log('Incoming Requests:', incomingRes.data);

    console.log('\n--- 3. User B Accepts Request from User A ---');
    const acceptRes = await axios.put(`${BASE_URL}/connections/accept`, {
      sender_id: userA.user_id
    }, {
      headers: { Authorization: `Bearer ${userB.token}` }
    });
    console.log('Accept Response:', acceptRes.data);

    console.log('\n--- 4. Checking Friends Lists ---');
    const friendsARes = await axios.get(`${BASE_URL}/connections/friends`, {
      headers: { Authorization: `Bearer ${userA.token}` }
    });
    console.log("User A's Friends:", friendsARes.data);

    console.log('\n--- 5. Checking Notifications on User A ---');
    const notifsRes = await axios.get(`${BASE_URL}/notifications`, {
      headers: { Authorization: `Bearer ${userA.token}` }
    });
    console.log('Notifications:', notifsRes.data);

    console.log('\n--- 6. Creating a Post on User B ---');
    const postRes = await axios.post(`${BASE_URL}/posts`, {
      photo_url: 'https://images.unsplash.com/photo-1439405326854-014607f694d7',
      caption: 'Sunset resonance'
    }, {
      headers: { Authorization: `Bearer ${userB.token}` }
    });
    const post = postRes.data;
    console.log('Created Post:', post);

    console.log('\n--- 7. Liking the Post from User A ---');
    const likeRes = await axios.post(`${BASE_URL}/posts/${post.post_id}/like`, {}, {
      headers: { Authorization: `Bearer ${userA.token}` }
    });
    console.log('Like Response:', likeRes.data);

    console.log('\n--- 8. Commenting on the Post from User A ---');
    const commentRes = await axios.post(`${BASE_URL}/posts/${post.post_id}/comments`, {
      comment_text: 'Stunning!'
    }, {
      headers: { Authorization: `Bearer ${userA.token}` }
    });
    console.log('Comment Response:', commentRes.data);

    console.log('\n--- 9. Fetching User B\'s Posts & Comments from User A ---');
    const postsRes = await axios.get(`${BASE_URL}/posts/${userB.user_id}`, {
      headers: { Authorization: `Bearer ${userA.token}` }
    });
    console.log('User B Posts seen by User A:', postsRes.data);

    const commentsRes = await axios.get(`${BASE_URL}/posts/${post.post_id}/comments`, {
      headers: { Authorization: `Bearer ${userA.token}` }
    });
    console.log('Comments seen by User A:', commentsRes.data);

    console.log('\n--- 10. Updating User B Profile Photo URL ---');
    const photoRes = await axios.put(`${BASE_URL}/users/profile-photo`, {
      profile_photo_url: 'https://images.unsplash.com/photo-1511920170033-f8396924c348'
    }, {
      headers: { Authorization: `Bearer ${userB.token}` }
    });
    console.log('Profile Photo Update Response:', photoRes.data);

    console.log('\n--- 11. Fetching Stats on User B ---');
    const statsRes = await axios.get(`${BASE_URL}/users/stats`, {
      headers: { Authorization: `Bearer ${userB.token}` }
    });
    console.log('User B Stats:', statsRes.data);

    console.log('\nAll social and interaction tests passed successfully!');
  } catch (err) {
    console.error('Test Failed:', err.response ? err.response.data : err.message);
  }
};

runSocialTests();
