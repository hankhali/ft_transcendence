const crypto = require('crypto');

// A random value sent to Google and kept in a short-lived cookie. Google sends
// it back, and the callback only continues when both match, so another site
// can't push its own Google login into this browser.
const STATE_COOKIE = 'oauth_state';
function readCookie(request, name) {
  const header = request.headers.cookie || '';
  const found = header.split(';').map((part) => part.trim()).find((part) => part.startsWith(name + '='));
  return found ? decodeURIComponent(found.slice(name.length + 1)) : null;
}
function stateCookie(value, maxAge) {
  const secure = (process.env.FRONTEND_URL || process.env.RENDER_EXTERNAL_URL || '').startsWith('https') ? '; Secure' : '';
  return `${STATE_COOKIE}=${encodeURIComponent(value)}; Path=/auth/google; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

// Google sign-in is optional. Without GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET
// the routes below stay off and the frontend hides the Google button.
const googleEnabled = () => Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
// On Render, RENDER_EXTERNAL_URL is set automatically to the public https URL.
const frontendUrl = () => process.env.FRONTEND_URL || process.env.RENDER_EXTERNAL_URL || '';
const callbackUrl = () => process.env.GOOGLE_CALLBACK_URL || `${frontendUrl()}/auth/google/callback`;

// A username for a Google account, made from the part of the email before
// the @ ("jane.doe@example.com" -> "jane_doe"), at most 15 characters, with a
// number added when it is already taken. The email itself is never shown.
function uniqueUsername(email) {
  const db = require('../queries/database');
  const base = (String(email || '').split('@')[0].replace(/[^A-Za-z0-9_]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '') || 'player').slice(0, 12);
  const taken = (name) => Boolean(db.prepare('SELECT 1 FROM users WHERE username = ?').get(name));
  if (!taken(base)) return base;
  for (let n = 2; n < 1000; n++) {
    const candidate = `${base}${n}`.slice(0, 15);
    if (!taken(candidate)) return candidate;
  }
  return `${base}${crypto.randomInt(1000, 99999)}`.slice(0, 15);
}

async function authRoutes(fastify, options) {
  // Tells the frontend which sign-in options to show
  fastify.get('/auth/config', async () => ({ googleEnabled: googleEnabled() }));

  // Google OAuth initiation route
  fastify.get('/auth/google', async (request, reply) => {
    if (!googleEnabled()) {
      return reply.redirect(`${frontendUrl()}/?error=google_disabled`);
    }
    const state = crypto.randomBytes(24).toString('hex');
    const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?` +
      `client_id=${encodeURIComponent(process.env.GOOGLE_CLIENT_ID)}&` +
      `redirect_uri=${encodeURIComponent(callbackUrl())}&` +
      `scope=${encodeURIComponent('profile email')}&` +
      `response_type=code&` +
      `state=${state}`;

    reply.header('Set-Cookie', stateCookie(state, 600));
    return reply.redirect(authUrl);
  });

  // Google OAuth callback route
  fastify.get('/auth/google/callback', async (request, reply) => {
    const { code, state } = request.query;
    const expectedState = readCookie(request, STATE_COOKIE);
    reply.header('Set-Cookie', stateCookie('', 0)); // one use only

    if (!googleEnabled()) {
      return reply.redirect(`${frontendUrl()}/?error=google_disabled`);
    }
    if (!state || !expectedState || state.length !== expectedState.length ||
        !crypto.timingSafeEqual(Buffer.from(state), Buffer.from(expectedState))) {
      return reply.redirect(`${frontendUrl()}/?error=oauth_failed`);
    }
    if (!code) {
      return reply.redirect(`${frontendUrl()}/?error=no_code`);
    }

    try {
      // Exchange code for access token
      const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          client_id: process.env.GOOGLE_CLIENT_ID,
          client_secret: process.env.GOOGLE_CLIENT_SECRET,
          code: code,
          grant_type: 'authorization_code',
          redirect_uri: callbackUrl(),
        }),
      });

      const tokenData = await tokenResponse.json();
      
      if (!tokenData.access_token) {
        return reply.redirect(`${frontendUrl()}/?error=token_failed`);
      }

      // Get user profile from Google
      const profileResponse = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
        headers: {
          'Authorization': `Bearer ${tokenData.access_token}`,
        },
      });

      const profile = await profileResponse.json();
      
      if (!profile.id || !profile.email || profile.verified_email !== true) {
        return reply.redirect(`${frontendUrl()}/?error=profile_failed`);
      }

      // Find the account already linked to this Google account, or create one.
      // An existing password account with the same email is never taken over:
      // registering doesn't prove the email belongs to that person.
      const db = fastify.db || require('../queries/database');
      const existingUser = db.prepare('SELECT id, username, alias, email, avatar FROM users WHERE google_id = ?').get(profile.id);
      const emailTaken = !existingUser && db.prepare('SELECT id FROM users WHERE email = ?').get(profile.email);

      let user;
      if (existingUser) {
        user = existingUser;
        // Older Google accounts got their whole email as username, which other
        // players could see in friend search: give them a proper one.
        if (user.username.includes('@')) {
          const username = uniqueUsername(user.username);
          db.prepare('UPDATE users SET username = ? WHERE id = ?').run(username, user.id);
          if (!user.alias || user.alias.includes('@')) {
            db.prepare('UPDATE users SET alias = ? WHERE id = ?').run(username, user.id);
          }
          user = db.prepare('SELECT id, username, alias, email, avatar FROM users WHERE id = ?').get(user.id);
        }
      } else if (emailTaken) {
        return reply.redirect(`${frontendUrl()}/?error=email_in_use`);
      } else {
        const usernameToUse = uniqueUsername(profile.email);
        const aliasToUse = String(profile.name || usernameToUse).slice(0, 15);
        
        const insert = db.prepare('INSERT INTO users (alias, username, email, google_id) VALUES (?, ?, ?, ?)');
        const info = insert.run(aliasToUse, usernameToUse, profile.email, profile.id);
        
        user = db.prepare('SELECT id, username, alias, email, avatar FROM users WHERE id = ?').get(info.lastInsertRowid);
      }

      // Generate JWT token
      const token = fastify.jwt.sign({ 
        id: user.id, 
        username: user.username 
      }, { expiresIn: '24h' });

      // Redirect to frontend with token
      return reply.redirect(`${frontendUrl()}/#token=${encodeURIComponent(token)}`);
      
    } catch (error) {
      console.error('Google OAuth error:', error);
      return reply.redirect(`${frontendUrl()}/?error=oauth_failed`);
    }
  });
}

module.exports = authRoutes;
