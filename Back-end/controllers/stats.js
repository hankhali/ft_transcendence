// Game statistics for the dashboard
const db = require('../queries/database');

// Each game is assumed to last about this long; games don't record their length
const MINUTES_PER_GAME = 5;

// Monday of the week a "YYYY-MM-DD HH:MM:SS" timestamp falls in, as YYYY-MM-DD
function weekStart(playedAt) {
    const date = new Date(String(playedAt).replace(' ', 'T') + 'Z');
    if (isNaN(date.getTime())) return null;
    const daysSinceMonday = (date.getUTCDay() + 6) % 7;
    date.setUTCDate(date.getUTCDate() - daysSinceMonday);
    return date.toISOString().slice(0, 10);
}

async function getUserStats(userId) {
    // Only games that were played to the end and that this player took part in
    const games = db.prepare(`
        SELECT user_score, opponent_score, played_at
        FROM game_history
        WHERE user_id = ? AND result NOT IN ('pending', 'DID_NOT_PARTICIPATE')
        ORDER BY played_at ASC, id ASC
    `).all(userId);

    const isWin = (game) => game.user_score > game.opponent_score;
    const gamesPlayed = games.length;
    const wins = games.filter(isWin).length;
    const losses = gamesPlayed - wins;
    const winRate = gamesPlayed > 0 ? Math.round((wins / gamesPlayed) * 100) : 0;

    // Win streaks: the longest run of wins, and the run that is still going
    let longestStreak = 0;
    let run = 0;
    for (const game of games) {
        run = isWin(game) ? run + 1 : 0;
        longestStreak = Math.max(longestStreak, run);
    }
    const currentStreak = run;

    const totalPoints = games.reduce((sum, game) => sum + game.user_score, 0);
    const averageScore = gamesPlayed > 0 ? Math.round((totalPoints / gamesPlayed) * 10) / 10 : 0;
    const totalPlayTime = gamesPlayed * MINUTES_PER_GAME;
    const perfectGames = games.filter(game => isWin(game) && game.opponent_score === 0).length;

    const friendsCount = db.prepare(`
        SELECT COUNT(*) AS count FROM friends
        WHERE (user_id = ? OR friend_id = ?) AND friend_request = 'accepted'
    `).get(userId, userId).count;

    const achievements = {
        winStreakMaster: longestStreak >= 10,
        centuryClub: gamesPlayed >= 100,
        perfectPlayer: perfectGames > 0,
        socialButterfly: friendsCount >= 10
    };

    // Wins and losses per week (labelled with the Monday the week starts on)
    const weeks = new Map();
    for (const game of games) {
        const week = weekStart(game.played_at);
        if (!week) continue;
        const entry = weeks.get(week) || { week, wins: 0, losses: 0, gamesPlayed: 0 };
        entry.gamesPlayed++;
        if (isWin(game)) entry.wins++; else entry.losses++;
        weeks.set(week, entry);
    }
    const weeklyStats = [...weeks.values()];

    // A rating that starts at 1000 and moves after every game, like a simple Elo
    const skillProgression = [];
    let skill = 1000;
    for (const game of games) {
        const margin = Math.abs(game.user_score - game.opponent_score);
        skill += isWin(game) ? 20 + Math.min(10, margin * 2) : -15 - Math.min(10, margin * 2);
        skill = Math.max(0, skill);
        skillProgression.push({ date: String(game.played_at).slice(0, 10), skill: Math.round(skill) });
    }
    if (skillProgression.length === 0) {
        skillProgression.push({ date: new Date().toISOString().slice(0, 10), skill });
    }

    return {
        gamesPlayed,
        wins,
        losses,
        winRate,
        currentStreak,
        longestStreak,
        averageScore,
        totalPlayTime,
        averageMatchDuration: MINUTES_PER_GAME,
        perfectGames,
        achievements,
        weeklyStats,
        skillProgression
    };
}

module.exports = { getUserStats };
