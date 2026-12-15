// Small checks shared by the controllers.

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

// One password rule for sign-up and password changes: at least 8 characters
// with an uppercase letter, a lowercase letter, a number and one of @$!%*?&
const STRONG_PASSWORD = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]{8,}$/;
function assertStrongPassword(password) {
    if (typeof password !== 'string' || !STRONG_PASSWORD.test(password)) {
        throw httpError(400, 'Password must be at least 8 characters long and include uppercase, lowercase, number, and one of @$!%*?&');
    }
}

module.exports = { httpError, assertMatchScore, assertStrongPassword, WINNING_SCORE };
