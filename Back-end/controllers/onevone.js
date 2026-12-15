// hanieh added: Standalone 1v1 match controller
const db = require('../queries/database');
const { httpError, assertMatchScore } = require('./validation');

const insertHistoryRow = db.prepare(`INSERT INTO game_history (user_id, opponent_id, user_score, opponent_score, result, round, tournament_id) VALUES (?, ?, 0, 0, 'pending', '1v1', NULL)`);

// A local 1v1 is played on the logged-in player's keyboard against someone
// who did not log in. It is recorded in the starting player's history only:
// it must not change the other account's wins and losses.
async function createOneVOneMatch(player1Id, player2Input) {
    // hanieh added: If input is a string, treat as username and look up user ID
    let player2Id = player2Input;
    if (typeof player2Input === 'string') {
        const user = db.prepare('SELECT id FROM users WHERE username = ?').get(player2Input);
        if (!user) {
            throw httpError(404, 'Opponent username not found');
        }
        player2Id = user.id;
    }
    // hanieh added: Prevent playing against self
    if (player1Id === player2Id) {
        throw httpError(400, 'You cannot play against yourself in a 1v1 match.');
    }
    // A match the player left before the end never gets a result: drop it
    db.prepare(`DELETE FROM game_history WHERE user_id = ? AND round = '1v1' AND result = 'pending'`).run(player1Id);
    const insertResult = insertHistoryRow.run(player1Id, player2Id);
    return { matchId: insertResult.lastInsertRowid };
}

// Enter the result of a local 1v1: only for the player's own match, only once,
// and only with a score a real game could end on.
async function updateOneVOneMatchResult(matchId, player1Score, player2Score, requesterId) {
    const match = db.prepare(`SELECT id, user_id, opponent_id, result FROM game_history WHERE id = ? AND user_id = ? AND round = '1v1'`).get(Number(matchId), requesterId);
    if (!match) {
        throw httpError(404, 'No match found');
    }
    if (match.result !== 'pending') {
        throw httpError(409, 'This match already has a result');
    }
    assertMatchScore(player1Score, player2Score);

    let winner, loser;
    if (player1Score > player2Score) {
        winner = match.user_id;
        loser = match.opponent_id;
    } else if (player2Score > player1Score) {
        winner = match.opponent_id;
        loser = match.user_id;
    }
    
    db.prepare(`UPDATE game_history SET user_score = ?, opponent_score = ?, winner_id = ?, loser_id = ?, played_at = CURRENT_TIMESTAMP, result = 'finished' WHERE id = ?`).run(player1Score, player2Score, winner, loser, match.id);
    return { success: true };
}

// Save a finished online match. The server ran this game itself, so it is the
// one case where the result goes into both players' histories.
const fillOnlineRows = db.transaction((rows) => {
    const update = db.prepare(`UPDATE game_history SET user_score = ?, opponent_score = ?, winner_id = ?, loser_id = ?, played_at = CURRENT_TIMESTAMP, result = 'finished' WHERE id = ?`);
    for (const row of rows) {
        update.run(row.userScore, row.opponentScore, row.winnerId, row.loserId, row.id);
    }
});

async function saveOnlineMatchResult(player1Id, player2Id, player1Score, player2Score, winnerId) {
    const matchId = insertHistoryRow.run(player1Id, player2Id).lastInsertRowid;
    const mirrorMatchId = insertHistoryRow.run(player2Id, player1Id).lastInsertRowid;
    const loserId = winnerId === player1Id ? player2Id : player1Id;
    fillOnlineRows([
        { id: matchId, userScore: player1Score, opponentScore: player2Score, winnerId, loserId },
        { id: mirrorMatchId, userScore: player2Score, opponentScore: player1Score, winnerId, loserId }
    ]);
    return { matchId, mirrorMatchId };
}

module.exports = { createOneVOneMatch, updateOneVOneMatchResult, saveOnlineMatchResult };