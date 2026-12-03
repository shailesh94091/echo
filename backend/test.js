const axios = require('axios');

const BASE_URL = 'http://localhost:3000/api';

const runTests = async () => {
  try {
    console.log('--- Testing /api/auth/register ---');
    const registerRes = await axios.post(`${BASE_URL}/auth/register`, {
      username: 'testuser_' + Date.now(),
      email: `test${Date.now()}@vibe.io`,
      password: 'securepassword123'
    });
    console.log('Register Success:', registerRes.data);
    const { user_id, token } = registerRes.data;

    console.log('\n--- Testing /api/auth/login ---');
    const loginRes = await axios.post(`${BASE_URL}/auth/login`, {
      username: registerRes.config.data ? JSON.parse(registerRes.config.data).username : 'test',
      password: 'securepassword123'
    });
    console.log('Login Success:', loginRes.data);

    console.log('\n--- Testing /api/bridge/telemetry ---');
    const telemetryRes = await axios.post(`${BASE_URL}/bridge/telemetry`, {
      user_id: user_id,
      event_type: 'Like',
      social_source: 'TikTok',
      tag: 'SolarMinimalism'
    });
    console.log('Telemetry Success:', telemetryRes.data);

    console.log('\n--- Testing /api/users/me ---');
    const meRes = await axios.get(`${BASE_URL}/users/me`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    console.log('Me Success:', meRes.data);

    console.log('\n--- Testing PUT /api/users/privacy ---');
    const privacyRes = await axios.put(`${BASE_URL}/users/privacy`, {
      privacy_level: 'FriendsOnly'
    }, {
      headers: { Authorization: `Bearer ${token}` }
    });
    console.log('Privacy Update Success:', privacyRes.data);

    const meRes2 = await axios.get(`${BASE_URL}/users/me`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    console.log('Me (Post-Privacy-Change) Success:', meRes2.data);

    console.log('\nAll tests passed successfully!');
  } catch (error) {
    console.error('Test Failed:', error.response ? error.response.data : error.message);
  }
};

runTests();
