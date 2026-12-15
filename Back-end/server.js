// hanieh added: Register onevone route for standalone 1v1 matches
// This is for frontend 1v1 games, not tournaments
// I am responsible for frontend, so I added this route registration
require('dotenv').config();
const fs = require('fs');
const path = require('path');

const fastify = require('fastify')({
    logger: true,
    // Render, nginx and the Vite dev server all sit in front of this server,
    // so the client address comes from X-Forwarded-For (used by rate limiting).
    trustProxy: true,
    // The frontend calls some endpoints as /api/... (nginx strips that prefix
    // locally). Strip it here too, so the same paths work without nginx.
    rewriteUrl: (req) => (req.url === '/api' || req.url.startsWith('/api/')) ? (req.url.slice(4) || '/') : req.url
});

// uploads/ holds the players' pictures and is not in git. The shared avatars
// the app ships with live in assets/ and are copied in when missing (fresh
// clone, new Docker container or a new Render instance).
const UPLOADS_DIR = path.join(__dirname, 'uploads');
fs.mkdirSync(UPLOADS_DIR, { recursive: true });
for (const name of ['default.jpg', 'ai-avatar.svg']) {
    const target = path.join(UPLOADS_DIR, name);
    if (!fs.existsSync(target)) fs.copyFileSync(path.join(__dirname, 'assets', name), target);
}

// Serve static files from uploads directory. Uploaded files are only ever
// shown as images: nosniff and a locked-down CSP stop a file that pretends to
// be an image from running as a page or script on this site.
fastify.register(require('@fastify/static'), {
    root: UPLOADS_DIR,
    prefix: '/uploads/',
    setHeaders: (res) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    }
});
// The frontend is served from the same address as the API (nginx, Render, or
// the Vite proxy), so cross-origin requests are only allowed from the site's
// own public address.
const allowedOrigins = [process.env.FRONTEND_URL, process.env.RENDER_EXTERNAL_URL].filter(Boolean);
fastify.register(require('@fastify/cors'), {
    origin: allowedOrigins.length ? allowedOrigins : false,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization']
});

// Rate limits are set per route (login, register, uploads), not globally
fastify.register(require('@fastify/rate-limit'), { global: false });

fastify.register(require('@fastify/multipart'), {
    limits: { fileSize: 2 * 1024 * 1024, files: 1 } // avatars: one file, up to 2 MB
});
// WebSocket support for online matches (must be registered before the routes)
fastify.register(require('@fastify/websocket'), {
    options: { maxPayload: 4096 }
});

const db = require('./queries/database');

// Make database available to routes
fastify.decorate('db', db);

// Health check for hosting platforms (reachable as /health and /api/health)
fastify.get('/health', async () => ({ status: 'ok' }));

fastify.register(require('./routes/users'));
fastify.register(require('./routes/tournaments'));
fastify.register(require('./routes/onevone')); // hanieh added
fastify.register(require('./routes/ai')); // hanieh added: AI match route
fastify.register(require('./routes/auth')); // Google OAuth routes
fastify.register(require('./routes/online')); // online multiplayer over WebSocket
fastify.register(require('@fastify/jwt'), {
    secret: process.env.JWT_SECRET
});



//a reusable preHandler that verifies tokens and attaches the user to request.user
fastify.decorate('authenticate', async (request, reply) => {
    try{
        await request.jwtVerify();

        console.log('[🔐 AUTH DEBUG] JWT payload after verification:', request.user);
        console.log('[🔐 AUTH DEBUG] JWT user ID from token:', request.user.id);

        //fetch user from db, ensure user still exists
        const user = db.prepare('SELECT id, username, alias, avatar FROM users WHERE id = ?').get(request.user.id);
        console.log('[🔐 AUTH DEBUG] User from database:', user);

        if(!user){
            return reply.code(401).send({error: 'Invalid token (user not found)'});
        }
        request.user = user;
        console.log('[🔐 AUTH DEBUG] Final request.user set to:', request.user);

        // Update last_seen timestamp and set status to online for active users (heartbeat)
        db.prepare('UPDATE users SET last_seen = CURRENT_TIMESTAMP, current_status = ? WHERE id = ?').run('online', user.id);
        console.log('[💓 HEARTBEAT] Updated last_seen and set online status for user:', user.id);
    }
    catch(error){
        // Expired or invalid token: the frontend sends the user back to the login page
        return reply.code(401).send({error: 'Not authenticated'});
    }
});


// Optional: serve the built frontend from this server (used for the single
// service deployment on Render). Locally, nginx serves the frontend instead.
const frontendDir = process.env.FRONTEND_DIST ? path.resolve(process.env.FRONTEND_DIST) : null;
if (frontendDir && fs.existsSync(path.join(frontendDir, 'index.html'))) {
    fastify.register(require('@fastify/static'), {
        root: frontendDir,
        prefix: '/',
        wildcard: false,      // one route per built file; unknown paths fall through
        decorateReply: false  // reply.sendFile already comes from the uploads instance
    });

    const isBackendPath = (url) =>
        url.startsWith('/api/') || url.startsWith('/ws/') || url.startsWith('/uploads/') || url.startsWith('/auth/');

    // A browser opening (or refreshing) an app page gets index.html, even when
    // the backend has a GET route with the same path, as nginx does locally.
    fastify.addHook('onRequest', async (request, reply) => {
        if (request.method !== 'GET') return;
        const url = request.originalUrl || request.url;
        const accept = request.headers.accept || '';
        const pathname = url.split('?')[0];
        if (!accept.includes('text/html') || isBackendPath(url) || pathname === '/' || path.extname(pathname)) return;
        return reply.sendFile('index.html', frontendDir);
    });

    fastify.setNotFoundHandler((request, reply) => {
        const url = request.originalUrl || request.url;
        if (request.method === 'GET' && !isBackendPath(url) && !path.extname(url.split('?')[0])) {
            return reply.sendFile('index.html', frontendDir);
        }
        return reply.code(404).send({ error: 'Not found' });
    });
    fastify.log.info(`Serving frontend from ${frontendDir}`);
}


const PORT = process.env.PORT ? parseInt(process.env.PORT) : 5001;
const start = async () => {
    try {
        await fastify.listen({port: PORT, host: '0.0.0.0'})
    }
    catch(error){
        fastify.log.error(error);
        process.exit(1);
    }
};

start();
