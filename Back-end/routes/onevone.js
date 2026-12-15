// hanieh added: Standalone 1v1 match routes
const { createOneVOneMatch, updateOneVOneMatchResult } = require('../controllers/onevone');

async function onevoneRoutes(fastify, options) {
    // Create a new 1v1 match
    fastify.post('/onevone/start', { preHandler: [fastify.authenticate] }, async (request, reply) => {
        try {
            const player1Id = request.user.id;
            const { player2Username } = request.body || {};
            const result = await createOneVOneMatch(player1Id, player2Username);
            return reply.code(200).send(result);
        } catch (error) {
            return reply.code(error.statusCode || 400).send({ error: error.message });
        }
    });

        // hanieh added: /onevone/start - Start a new 1v1 match
        // hanieh added: /onevone/finish - Submit result for a 1v1 match
    // Submit result for a 1v1 match
    // A real game to 5 takes a while, so a flood of results is not real play
    fastify.post('/onevone/finish', {
        preHandler: [fastify.authenticate],
        config: { rateLimit: { hook: 'preHandler', max: 6, timeWindow: '1 minute', keyGenerator: (request) => '1v1:' + request.user.id } }
    }, async (request, reply) => {
        try {
            const { matchId, player1Score, player2Score } = request.body;
            const result = await updateOneVOneMatchResult(matchId, player1Score, player2Score, request.user.id);
            return reply.code(200).send(result);
        } catch (error) {
            return reply.code(error.statusCode || 400).send({ error: error.message });
        }
    });
}

module.exports = onevoneRoutes;
// hanieh added