// Small helpers shared by the match and tournament controllers.

// An error that carries the HTTP status the route should answer with.
function httpError(statusCode, message) {
    const error = new Error(message);
    error.statusCode = statusCode;
    return error;
}

// Local, AI and tournament games all end when one side reaches this score.
const WINNING_SCORE = 5;

// Games run in the browser, so the server can't watch them. It can at least
// refuse results that no real game could produce: whole numbers, one side on
// exactly WINNING_SCORE, the other below it.
function assertMatchScore(scoreA, scoreB) {
    const valid = (n) => Number.isInteger(n) && n >= 0 && n <= WINNING_SCORE;
    if (!valid(scoreA) || !valid(scoreB) || scoreA === scoreB || Math.max(scoreA, scoreB) !== WINNING_SCORE) {
        throw httpError(400, `Invalid score: one player must have ${WINNING_SCORE} points and the other fewer`);
    }
}

module.exports = { httpError, assertMatchScore, WINNING_SCORE };
