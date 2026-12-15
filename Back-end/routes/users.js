// Accounts, profiles, avatars and friends
const {
    createUser,
    userLogIn,
    deleteMyAccount,
    getUserdata,
    updateUserProfile,
    setAlias,
    searchFriends,
    addFriends,
    requestResponse,
    viewPendingRequests,
    viewSentRequests,
    listFriends,
    removeFriend,
    removeAvatar,
    deleteOwnAvatarFile
} = require('../controllers/users');
const { getUserStats } = require('../controllers/stats');

const db = require('../queries/database');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// How long a login stays valid. The frontend sends the user back to the
// login page when a token has expired.
const TOKEN_LIFETIME = '24h';
// Sign-ups allowed per address per minute. The test suite raises it.
const REGISTER_LIMIT = Number(process.env.REGISTER_RATE_LIMIT) || 5;
// Players count as offline when they haven't made a request for this long
const OFFLINE_AFTER_MINUTES = 1;

// Work out an uploaded image's real type from its first bytes, instead of
// trusting the file name or the Content-Type the browser sent.
function detectImageType(buffer) {
    if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
    if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpg';
    const head = buffer.subarray(0, 12).toString('latin1');
    if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) return 'gif';
    if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'webp';
    return null;
}

// Mistakes the player can fix get their own status code (400, 404, 409);
// anything else is a server error.
function sendError(reply, error) {
    const status = error.statusCode || 500;
    if (status >= 500) reply.log.error(error);
    return reply.code(status).send({ error: status >= 500 ? 'Something went wrong' : error.message });
}


async function userRoutes(fastify, options){
    // At most 5 new accounts per minute from one address
    fastify.post('/register', { config: { rateLimit: { max: REGISTER_LIMIT, timeWindow: '1 minute' } } }, async (request, reply) => {
        try{
            const { username, password, email } = request.body || {};
            if(!username || !password || !email){
                return reply.code(400).send({error: 'All fields are required!'});
            }
            const newUser = await createUser(username, password, email);
            return reply.send({message: 'User registered successfully', userId: newUser.id});
        }
        catch(error){
            return sendError(reply, error);
        }
    });

    fastify.post('/set-alias', { preHandler: [fastify.authenticate] }, async (request, reply) => {
        try{
            const result = await setAlias(request.user.id, (request.body || {}).alias);
            return reply.send(result);
        }
        catch(error){
            return sendError(reply, error);
        }
    });

    // At most 10 attempts per minute for one username, whatever address they come from
    fastify.post('/login', { config: { rateLimit: {
        hook: 'preHandler', // runs after the body is read, so the username is available
        max: 10,
        timeWindow: '1 minute',
        keyGenerator: (request) => 'login:' + String((request.body && request.body.username) || '').toLowerCase()
    } } }, async (request, reply) => {
        try{
            const { username, password } = request.body || {};
            const userData = await userLogIn(username, password);
            db.prepare(`UPDATE users SET current_status = 'online', last_seen = CURRENT_TIMESTAMP WHERE id = ?`).run(userData.userId);
            const token = fastify.jwt.sign({ id: userData.userId, username: userData.username }, { expiresIn: TOKEN_LIFETIME });
            return reply.send({message: 'Login successful', token, userId: userData.userId, current_status: 'online'});
        }
        catch(error){
            return sendError(reply, error);
        }
    });

    fastify.post('/logout', { preHandler: [fastify.authenticate] }, async (request, reply) => {
        db.prepare("UPDATE users SET current_status = 'offline', last_seen = CURRENT_TIMESTAMP WHERE id = ?").run(request.user.id);
        return reply.send({ message: "Logged out successfully" });
    });

    // The logged-in player's friends with their online status.
    // (The :userId in the path is ignored: you can only see your own friends.)
    fastify.get('/friends-status/:userId', { preHandler: [fastify.authenticate] }, async (request, reply) => {
        try{
            const userId = request.user.id;
            db.prepare(`
                UPDATE users SET current_status = 'offline'
                WHERE current_status = 'online' AND last_seen < datetime('now', ?)
            `).run(`-${OFFLINE_AFTER_MINUTES} minutes`);

            const friends = db.prepare(`
                SELECT DISTINCT u.id, u.username, u.current_status, u.last_seen, u.avatar
                FROM friends f
                JOIN users u ON (
                    (f.user_id = ? AND u.id = f.friend_id) OR
                    (f.friend_id = ? AND u.id = f.user_id)
                )
                WHERE f.friend_request = 'accepted' AND u.id != ?
            `).all(userId, userId, userId);
            for (const friend of friends) {
                if (friend.last_seen) {
                    friend.last_seen = new Date(friend.last_seen + ' UTC').toISOString();
                }
            }
            return reply.send({ userId, friends });
        }
        catch(error){
            return sendError(reply, error);
        }
    });

    // The logged-in player's profile, history, friends and stats
    fastify.get('/me', {preHandler: [fastify.authenticate] }, async (request, reply) => {
        try {
            const id = request.user.id;
            const userData = await getUserdata(id);
            const stats = await getUserStats(id);

            // Ranking: players ordered by number of wins
            const ranked = db.prepare(`
                SELECT u.id,
                       (SELECT COUNT(*) FROM game_history g
                        WHERE g.user_id = u.id
                          AND g.result NOT IN ('pending', 'DID_NOT_PARTICIPATE')
                          AND g.user_score > g.opponent_score) AS wins
                FROM users u
                ORDER BY wins DESC, u.id ASC
            `).all();
            stats.ranking = ranked.findIndex(u => u.id === id) + 1;
            stats.totalPlayers = ranked.length;

            stats.friends = userData.user.friends || [];
            stats.friendsCount = stats.friends.length;
            stats.matchHistory = userData.gameHistory || [];
            stats.winStreakMaster = stats.achievements.winStreakMaster;
            stats.centuryClub = stats.achievements.centuryClub;
            stats.perfectPlayer = stats.achievements.perfectPlayer;
            stats.socialButterfly = stats.achievements.socialButterfly;

            if (typeof userData.user.bio !== 'string') userData.user.bio = '';
            return reply.send({ ...userData, stats });
        } catch (error) {
            return sendError(reply, error);
        }
    });

    // Update the logged-in player's profile. Only the fields sent are changed.
    fastify.patch('/me', { preHandler: [fastify.authenticate] }, async (request, reply) => {
        try {
            const body = request.body || {};
            const updates = {};
            if (body.username !== undefined) updates.username = body.username;
            if (body.email !== undefined) updates.email = body.email;
            if (body.alias !== undefined) updates.alias = body.alias;
            if (body.display_name !== undefined) updates.alias = body.display_name;
            if (body.bio !== undefined) updates.bio = body.bio;

            const newPassword = body.newPassword !== undefined ? body.newPassword : body.password;
            if (newPassword !== undefined) {
                if (body.confirmPassword !== undefined && newPassword !== body.confirmPassword) {
                    return reply.code(400).send({ error: 'New password and confirmation do not match.' });
                }
                updates.password = newPassword;
                updates.oldPassword = body.oldPassword;
            }
            if (Object.keys(updates).length === 0) {
                return reply.code(400).send({ error: 'No fields to update' });
            }

            const result = await updateUserProfile(request.user.id, updates);
            const response = { message: result.message, user: result.user };
            // The login token carries the username, so a new one is issued
            if (result.usernameChanged) {
                response.token = fastify.jwt.sign({ id: result.user.id, username: result.user.username }, { expiresIn: TOKEN_LIFETIME });
            }
            return reply.send(response);
        } catch (error) {
            return sendError(reply, error);
        }
    });

    // Upload a new avatar (one image, up to 2 MB)
    fastify.post('/uploads', {
        preHandler: [fastify.authenticate],
        config: { rateLimit: { max: 20, timeWindow: '1 minute' } }
    }, async (request, reply) => {
        try{
            const data = await request.file();
            if(!data){
                return reply.code(400).send({error: 'No file uploaded'});
            }
            // Read the whole file (multipart stops at 2 MB) and check what it really is
            const buffer = await data.toBuffer();
            if (data.file.truncated) {
                return reply.code(413).send({error: 'Image is too large (max 2 MB)'});
            }
            const ext = detectImageType(buffer);
            if (!ext) {
                return reply.code(415).send({error: 'Unsupported file type. Allowed: PNG, JPEG, GIF, WEBP'});
            }
            const uploadDir = path.join(__dirname, '..', 'uploads');
            fs.mkdirSync(uploadDir, { recursive: true });
            // The server picks the name, so nobody can overwrite another
            // user's picture or the shared default avatar.
            const userId = request.user.id;
            const fileName = `${userId}-${crypto.randomUUID()}.${ext}`;
            fs.writeFileSync(path.join(uploadDir, fileName), buffer);

            const previous = db.prepare('SELECT avatar FROM users WHERE id = ?').get(userId);
            db.prepare('UPDATE users SET avatar = ? WHERE id = ?').run(fileName, userId);
            if (previous) deleteOwnAvatarFile(userId, previous.avatar);

            return reply.send({message: 'Uploaded!', file: fileName});
        }
        catch(error){
            if (error && error.code === 'FST_REQ_FILE_TOO_LARGE') {
                return reply.code(413).send({error: 'Image is too large (max 2 MB)'});
            }
            return reply.code(400).send({error: error.message});
        }
    });

    fastify.delete('/me/avatar', { preHandler: [fastify.authenticate] }, async (request, reply) => {
        try{
            return reply.send(await removeAvatar(request.user.id));
        }
        catch(error){
            return sendError(reply, error);
        }
    });

    // Players the logged-in player can send a friend request to
    fastify.get('/search-friends', { preHandler: [fastify.authenticate] }, async (request, reply) => {
        try{
            return reply.send(await searchFriends(request.user.id));
        }
        catch(error){
            return sendError(reply, error);
        }
    });

    fastify.post('/add-friends', { preHandler: [fastify.authenticate] }, async (request, reply) => {
        try{
            return reply.send(await addFriends(request.user.id, (request.body || {}).friendId));
        }
        catch(error){
            return sendError(reply, error);
        }
    });

    // Friend requests waiting for the logged-in player's answer
    fastify.get('/friend/requests', { preHandler: [fastify.authenticate] }, async (request, reply) => {
        try{
            const pendingRequests = await viewPendingRequests(request.user.id);
            return reply.send({ pendingRequests });
        } catch(error){
            return sendError(reply, error);
        }
    });

    fastify.post('/friend/requests/:id/respond', { preHandler: [fastify.authenticate] }, async (request, reply) => {
        try{
            const response = await requestResponse(request.params.id, request.user.id, (request.body || {}).action);
            return reply.send(response);
        }
        catch(error){
            return sendError(reply, error);
        }
    });

    fastify.get('/list-friends', {preHandler: [fastify.authenticate] }, async (request, reply) => {
        try{
            return reply.send(await listFriends(request.user.id));
        }
        catch(error){
            return sendError(reply, error);
        }
    });

    // Requests the logged-in player sent that are still waiting
    fastify.get('/friend/requests/sent', { preHandler: [fastify.authenticate] }, async (request, reply) => {
        try {
            const sentRequests = await viewSentRequests(request.user.id);
            return reply.send({ sentRequests });
        } catch (error) {
            return sendError(reply, error);
        }
    });

    fastify.delete('/friends/:friendId', { preHandler: [fastify.authenticate] }, async (request, reply) => {
        try {
            await removeFriend(request.user.id, request.params.friendId);
            return reply.send({ message: 'Friend removed successfully' });
        } catch (error) {
            return sendError(reply, error);
        }
    });

    // Delete the logged-in player's account (password accounts confirm with their password)
    fastify.delete('/me', {
        preHandler: [fastify.authenticate],
        config: { rateLimit: { hook: 'preHandler', max: 5, timeWindow: '1 minute', keyGenerator: (request) => 'delete:' + request.user.id } }
    }, async (request, reply) => {
        try {
            const result = await deleteMyAccount(request.user.id, (request.body || {}).password);
            return reply.send(result);
        } catch (error) {
            return sendError(reply, error);
        }
    });
}

module.exports = userRoutes;
