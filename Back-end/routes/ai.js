// hanieh added: Standalone AI match routes
const { saveAIMatchResult } = require('../controllers/ai');

async function aiRoutes(fastify, options) {
    // hanieh added: Submit result for an AI match
    // A real game to 5 takes a while, so a flood of results is not real play
    fastify.post('/ai/finish', {
        preHandler: [fastify.authenticate],
        config: { rateLimit: { hook: 'preHandler', max: 6, timeWindow: '1 minute', keyGenerator: (request) => 'ai:' + request.user.id } }
    }, async (request, reply) => {
        try {
            const userId = request.user.id;
            const { playerScore, aiScore } = request.body;
            const result = await saveAIMatchResult(userId, playerScore, aiScore);
            return reply.code(200).send(result);
        } catch (error) {
            return reply.code(error.statusCode || 400).send({ error: error.message });
        }
    });
}

module.exports = aiRoutes; // hanieh added
