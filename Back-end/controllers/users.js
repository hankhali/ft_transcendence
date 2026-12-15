// Accounts, profiles and friends.
// Every error a player can cause is thrown with httpError, so the routes can
// answer with the right status code (400, 404, 409) instead of 500.

const db = require('../queries/database');
const bcrypt = require('bcryptjs');
const fs = require('fs');
const path = require('path');
const { httpError, assertStrongPassword } = require('./validation');

const MAX_USERNAME_LENGTH = 15;
const MAX_ALIAS_LENGTH = 15;
const MAX_BIO_LENGTH = 300;
// Something like name@example.com: no spaces, one @, a dot after it.
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const UPLOAD_DIR = path.join(__dirname, '..', 'uploads');
// Avatars this server saved look like "<userId>-<uuid>.<ext>"
const OWN_AVATAR = /^(\d+)-[0-9a-f-]{36}\.(png|jpg|gif|webp)$/;

// Delete a player's uploaded picture. Shared images (default.jpg and the
// like) and other players' pictures are never touched.
function deleteOwnAvatarFile(userId, avatar) {
    const match = typeof avatar === 'string' && avatar.match(OWN_AVATAR);
    if (match && Number(match[1]) === Number(userId)) {
        fs.rm(path.join(UPLOAD_DIR, avatar), { force: true }, () => {});
    }
}

function checkUsername(username) {
    if (typeof username !== 'string' || username.trim().length === 0) {
        throw httpError(400, 'Username is required');
    }
    const trimmed = username.trim();
    if (trimmed.length > MAX_USERNAME_LENGTH) {
        throw httpError(400, `Username cannot exceed ${MAX_USERNAME_LENGTH} characters`);
    }
    return trimmed;
}

function checkAlias(alias) {
    if (typeof alias !== 'string' || alias.trim().length === 0 || alias.trim().length > MAX_ALIAS_LENGTH) {
        throw httpError(400, `Display name is required and can be at most ${MAX_ALIAS_LENGTH} characters`);
    }
    return alias.trim();
}

function checkEmail(email) {
    if (typeof email !== 'string' || !EMAIL_REGEX.test(email.trim())) {
        throw httpError(400, 'Invalid email format');
    }
    return email.trim();
}

// Insert a new user into the database
async function createUser(username, password, email){
    username = checkUsername(username);
    if (typeof password !== 'string') {
        throw httpError(400, 'All fields are required!');
    }
    assertStrongPassword(password);
    email = checkEmail(email);

    const hashedPassword = await bcrypt.hash(password, 10);
    try{
        // The username doubles as the first display name
        const sql = db.prepare(`
            INSERT INTO users (username, password, avatar, email, alias)
            VALUES (?, ?, 'default.jpg', ?, ?)
        `).run(username, hashedPassword, email, username);
        return { id: sql.lastInsertRowid };
    }
    catch(error){
        if(error.code === 'SQLITE_CONSTRAINT_UNIQUE' || error.code === 'SQLITE_CONSTRAINT'){
            throw httpError(409, 'Username or email already exists');
        }
        throw error;
    }
}


async function setAlias(userId, alias){
    const user = db.prepare('SELECT id FROM users WHERE id = ?').get(userId);
    if(!user){
        throw httpError(404, 'User not found');
    }
    alias = checkAlias(alias);
    const exists = db.prepare('SELECT id FROM users WHERE alias = ? AND id != ?').get(alias, userId);
    if (exists) {
        throw httpError(409, 'Alias already taken');
    }
    db.prepare('UPDATE users SET alias = ? WHERE id = ?').run(alias, userId);
    return { message: 'Alias updated successfully', alias};
}


async function userLogIn(username, password){
    if(!username || !password){
        throw httpError(400, 'All fields are required');
    }
    if(typeof username !== 'string' || typeof password !== 'string'){
        throw httpError(400, 'Invalid username or password');
    }
    const user = db.prepare(`SELECT id, username, password FROM users WHERE username = ?`).get(username);

    // Same answer for an unknown user, a wrong password, or a Google-only
    // account with no password, so the reply doesn't reveal which usernames exist.
    const isMatched = Boolean(user && user.password) && await bcrypt.compare(password, user.password);
    if(!isMatched){
        throw httpError(400, 'Invalid username or password');
    }
    return {userId: user.id, username: user.username};
}

// SQLite stores times as "YYYY-MM-DD HH:MM:SS" in UTC. Send them as ISO 8601
// so the browser can show them in the player's own time zone.
function toIsoDate(value) {
    if (typeof value !== 'string' || value.length < 19) return value || null;
    return value.replace(' ', 'T') + (value.endsWith('Z') ? '' : 'Z');
}

// The logged-in player's own profile, match history and friends
async function getUserdata(userId){
    const row = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    if(!row){
        throw httpError(404, 'User not found');
    }
    // Never send the password hash to the client
    const { password: _password, ...fetchData } = row;
    fetchData.has_password = Boolean(row.password);

    // The player's own games, plus the tournaments they ran on this computer.
    // Matches that were never played to the end are left out.
    const history = db.prepare(`
        SELECT gh.*, u.username AS opponent, u.avatar AS opponentAvatar
        FROM game_history gh
        LEFT JOIN users u ON u.id = gh.opponent_id
        LEFT JOIN tournaments t ON t.id = gh.tournament_id
        WHERE (gh.user_id = ? OR (gh.tournament_id IS NOT NULL AND t.created_by = ?))
          AND gh.result != 'pending'
        ORDER BY gh.played_at DESC, gh.id DESC
    `).all(userId, userId);

    const mappedHistory = history.map(match => {
        let gameType = 'tournament';
        if (match.round === 'ai') gameType = 'ai';
        else if (match.round === '1v1') gameType = '1v1';

        let result;
        if (match.result === 'WIN') result = 'win';
        else if (match.result === 'LOSS') result = 'loss';
        else if (match.result === 'DID_NOT_PARTICIPATE') result = 'DID_NOT_PARTICIPATE';
        else result = match.user_score > match.opponent_score ? 'win' : 'loss';

        // Tournament rows keep "A vs B | Winner: A" in opponent_name
        const opponentName = match.opponent_name ? match.opponent_name.split(' | ')[0] : null;
        let opponent;
        let opponentAvatar;
        if (match.opponent_id === null) {
            opponent = opponentName || 'AI Opponent';
            opponentAvatar = opponentName ? '/uploads/default.jpg' : '/uploads/ai-avatar.svg';
        } else {
            opponent = match.opponent || 'Unknown';
            opponentAvatar = `/uploads/${match.opponentAvatar || 'default.jpg'}`;
        }
        return {
            id: match.id,
            opponent,
            opponentAvatar,
            score: `${match.user_score}-${match.opponent_score}`,
            gameType,
            result,
            date: toIsoDate(match.played_at)
        };
    });

    const friends = db.prepare(`
        SELECT u.id, u.username, u.avatar, u.current_status
        FROM users u
        JOIN friends f ON (
            (f.user_id = ? AND f.friend_id = u.id)
            OR (f.friend_id = ? AND f.user_id = u.id)
        )
        WHERE f.friend_request = 'accepted'
    `).all(userId, userId);
    return {user: {...fetchData, friends}, gameHistory: mappedHistory};
}


// Another player's public profile: no email, no password, no private data
async function getPublicProfile(targetUserId){
    const fetchData = db.prepare('SELECT username, alias, avatar, player_matches, player_wins, created_at FROM users WHERE id = ?').get(targetUserId);
    if(!fetchData){
        throw httpError(404, 'User not found');
    }
    const getGameHistory = db.prepare(`SELECT * FROM game_history WHERE user_id = ? AND result != 'pending' ORDER BY played_at DESC`).all(targetUserId);
    return {user: fetchData, gameHistory: getGameHistory};
}


// Update username, display name, email, bio and/or password.
// Everything is checked first and then saved together, so a bad field
// never leaves the profile half updated.
async function updateUserProfile(userId, updates){
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
    if(!user){
        throw httpError(404, 'User not found');
    }
    const changes = {};

    if (updates.username !== undefined) {
        const username = checkUsername(updates.username);
        if (username !== user.username) {
            if (db.prepare('SELECT 1 FROM users WHERE username = ? AND id != ?').get(username, userId)) {
                throw httpError(409, 'Username already taken, choose another one');
            }
            changes.username = username;
        }
    }

    if (updates.alias !== undefined) {
        const alias = checkAlias(updates.alias);
        if (alias !== user.alias) {
            if (db.prepare('SELECT 1 FROM users WHERE alias = ? AND id != ?').get(alias, userId)) {
                throw httpError(409, 'Display name already taken, choose another one');
            }
            changes.alias = alias;
        }
    }

    if (updates.email !== undefined) {
        const email = checkEmail(updates.email);
        if (email !== user.email) {
            if (db.prepare('SELECT 1 FROM users WHERE email = ? AND id != ?').get(email, userId)) {
                throw httpError(409, 'Email already in use');
            }
            changes.email = email;
        }
    }

    if (updates.bio !== undefined) {
        if (typeof updates.bio !== 'string' || updates.bio.length > MAX_BIO_LENGTH) {
            throw httpError(400, `Bio can be at most ${MAX_BIO_LENGTH} characters`);
        }
        changes.bio = updates.bio.trim();
    }

    if (updates.password !== undefined) {
        if (!user.password) {
            throw httpError(400, 'This account signs in with Google and has no password to change');
        }
        if (typeof updates.oldPassword !== 'string' || !updates.oldPassword) {
            throw httpError(400, 'old password is required');
        }
        if (typeof updates.password !== 'string') {
            throw httpError(400, 'New password is required');
        }
        if (!await bcrypt.compare(updates.oldPassword, user.password)) {
            throw httpError(400, 'old password is incorrect!');
        }
        assertStrongPassword(updates.password);
        changes.password = await bcrypt.hash(updates.password, 10);
    }

    const fields = Object.keys(changes);
    if (fields.length > 0) {
        const setClause = fields.map(field => `${field} = ?`).join(', ');
        db.prepare(`UPDATE users SET ${setClause} WHERE id = ?`).run(...fields.map(field => changes[field]), userId);
    }

    const saved = db.prepare('SELECT id, username, alias, email, bio FROM users WHERE id = ?').get(userId);
    return { message: 'Profile updated successfully!', user: saved, usernameChanged: Boolean(changes.username) };
}

async function removeAvatar(userId){
    const user = db.prepare(`SELECT id, avatar FROM users WHERE id = ?`).get(userId);
    if(!user){
        throw httpError(404, 'User not found');
    }
    if(!user.avatar || user.avatar === 'default.jpg'){
        throw httpError(400, 'No custom avatar to remove');
    }
    db.prepare(`UPDATE users SET avatar = 'default.jpg' WHERE id = ?`).run(userId);
    deleteOwnAvatarFile(userId, user.avatar);
    return { message: 'Avatar removed, reverted to default' };
}


// Players the logged-in player can send a friend request to: everyone except
// themselves, their friends and anyone with a request pending either way.
// A request that was declined doesn't hide the player.
async function searchFriends(userId) {
    const users = db.prepare(`
        SELECT u.id, u.username FROM users u
        WHERE u.id != ?
          AND u.id NOT IN (SELECT f.friend_id FROM friends f WHERE f.user_id = ? AND f.friend_request != 'rejected')
          AND u.id NOT IN (SELECT f.user_id FROM friends f WHERE f.friend_id = ? AND f.friend_request != 'rejected')
    `).all(userId, userId, userId);
    return {users};
}


// User A sends a friend request to user B; B accepts or declines it.
async function addFriends(userId, friendId){
    friendId = Number(friendId);
    if (!Number.isInteger(friendId) || friendId <= 0) {
        throw httpError(400, 'friend id is required');
    }
    if(userId === friendId){
        throw httpError(400, 'you cannot add yourself as a friend');
    }
    if (!db.prepare('SELECT id FROM users WHERE id = ?').get(friendId)){
        throw httpError(404, 'User not found');
    }

    const existing = db.prepare('SELECT * FROM friends WHERE (user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?)').get(userId, friendId, friendId, userId);
    if (existing) {
        if (existing.friend_request === 'accepted') {
            throw httpError(409, 'You are already friends');
        }
        if (existing.friend_request === 'pending') {
            throw httpError(409, 'A friend request is already pending');
        }
        // An old declined request: clear it so a new one can be sent
        db.prepare('DELETE FROM friends WHERE id = ?').run(existing.id);
    }

    db.prepare(`INSERT INTO friends (user_id, friend_id, friend_request) VALUES (?, ?, 'pending')`).run(userId, friendId);
    return {message: "Friend request sent!", friendId};
}

async function requestResponse(requestId, userId, action){
    const request = db.prepare(`SELECT id, friend_id, friend_request FROM friends WHERE id = ?`).get(Number(requestId));
    // Only the player who received the request can answer it
    if(!request || request.friend_id !== userId){
        throw httpError(404, 'Friend request not found');
    }
    if (request.friend_request !== 'pending') {
        throw httpError(409, 'This request has already been answered');
    }
    if(action === 'accepted'){
        db.prepare(`UPDATE friends SET friend_request = 'accepted' WHERE id = ?`).run(request.id);
        return {message: "Friend request accepted!"};
    }
    if(action === 'rejected'){
        // Removing the row lets either player send a new request later
        db.prepare(`DELETE FROM friends WHERE id = ?`).run(request.id);
        return {message: "Friend request rejected!"};
    }
    throw httpError(400, 'Invalid action');
}

async function viewPendingRequests(userId){
    const pendingRequests = db.prepare(`
        SELECT f.id, f.user_id AS sender_id, u.username AS sender_username
        FROM friends f
        JOIN users u ON u.id = f.user_id
        WHERE f.friend_id = ? AND f.friend_request = 'pending'
    `).all(userId);
    return {pendingRequests};
}


async function listFriends(userId){
    return db.prepare(`SELECT u.username , u.alias, u.avatar, f.friend_request FROM friends f
        JOIN users u ON (u.id = CASE WHEN f.user_id = ? THEN f.friend_id ELSE f.user_id END)
        WHERE (f.user_id = ? OR f.friend_id = ?) AND f.friend_request = 'accepted'`).all(userId, userId, userId);
}

// Requests the logged-in player sent that are still waiting for an answer
async function viewSentRequests(userId) {
    return db.prepare(`
        SELECT f.id, f.friend_id AS receiver_id, u.username AS receiver_username
        FROM friends f
        JOIN users u ON u.id = f.friend_id
        WHERE f.user_id = ? AND f.friend_request = 'pending'
    `).all(userId);
}


async function removeFriend(userId, friendId){
    friendId = Number(friendId);
    if(!Number.isInteger(friendId) || userId === friendId){
        throw httpError(400, 'Invalid friend');
    }
    const friendship = db.prepare(`SELECT id FROM friends WHERE ((user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?)) AND friend_request = 'accepted'`).get(userId, friendId, friendId, userId);
    if(!friendship){
        throw httpError(404, 'Friendship does not exist');
    }
    db.prepare('DELETE FROM friends WHERE (user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?)').run(userId, friendId, friendId, userId);
    return {message: "Friend removed successfully!"};
}


// Delete the logged-in player's account and everything that belongs only to
// them. Other players keep their match history; those games now show
// "Deleted player" as the opponent.
async function deleteMyAccount(userId, password){
    const user = db.prepare('SELECT id, password, avatar FROM users WHERE id = ?').get(userId);
    if (!user) {
        throw httpError(404, 'User not found');
    }
    // Password accounts must confirm with their password. Google accounts
    // have none; the login token is their proof.
    if (user.password) {
        if (typeof password !== 'string' || !password) {
            throw httpError(400, 'Password is required to delete account');
        }
        if (!await bcrypt.compare(password, user.password)) {
            throw httpError(400, 'Password is incorrect');
        }
    }

    const removeEverything = db.transaction(() => {
        const ownTournaments = db.prepare('SELECT id FROM tournaments WHERE created_by = ?').all(userId);
        for (const { id } of ownTournaments) {
            db.prepare('DELETE FROM game_history WHERE tournament_id = ?').run(id);
            db.prepare('DELETE FROM tournament_players WHERE tournament_id = ?').run(id);
        }
        db.prepare('DELETE FROM tournaments WHERE created_by = ?').run(userId);
        db.prepare('UPDATE tournaments SET winner_id = NULL WHERE winner_id = ?').run(userId);
        db.prepare('UPDATE tournaments SET player_id = NULL WHERE player_id = ?').run(userId);

        db.prepare('DELETE FROM game_history WHERE user_id = ?').run(userId);
        db.prepare(`UPDATE game_history SET opponent_id = NULL, opponent_name = 'Deleted player' WHERE opponent_id = ?`).run(userId);
        db.prepare('UPDATE game_history SET winner_id = NULL WHERE winner_id = ?').run(userId);
        db.prepare('UPDATE game_history SET loser_id = NULL WHERE loser_id = ?').run(userId);

        db.prepare('DELETE FROM friends WHERE user_id = ? OR friend_id = ?').run(userId, userId);
        db.prepare('DELETE FROM users WHERE id = ?').run(userId);
    });
    removeEverything();
    deleteOwnAvatarFile(userId, user.avatar);
    return { message: 'Account deleted' };
}

module.exports = {
    createUser,
    userLogIn,
    getUserdata,
    getPublicProfile,
    removeAvatar,
    setAlias,
    searchFriends,
    addFriends,
    removeFriend,
    requestResponse,
    viewPendingRequests,
    viewSentRequests,
    listFriends,
    updateUserProfile,
    deleteMyAccount,
    deleteOwnAvatarFile,
    toIsoDate
};
