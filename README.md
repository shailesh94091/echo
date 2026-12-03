# Echo

A social app that matches people on shared interests.

- **frontend/**: React 19, TypeScript, Vite and Tailwind CSS. Deploys to Vercel.
- **backend/**: Node.js, Express and PostgreSQL, with real-time chat over Socket.IO. Deploys to Render.

## What it does

- Profiles, photo posts, likes, comments, friend requests and notifications
- Real-time one-to-one chat
- Sign-in with JWT access tokens and rotating, hashed refresh tokens
- Optional links to Instagram, TikTok and X accounts over OAuth
- Interest tags generated with the Gemini API, with a local fallback when no key is set

## Run it locally

```bash
# back end
cd backend
cp .env.example .env   # fill in the values
npm install
node init_db.js
node server.js

# front end
cd ../frontend
npm install
npm run dev
```

No secrets are stored in this repository. In production the back end refuses to start unless `JWT_SECRET` and `SESSION_SECRET` are set.
