FROM node:22-alpine

WORKDIR /app

# Copy package files first for better caching
COPY package*.json .npmrc ./

# Install dependencies with optimizations
RUN npm ci --omit=dev --no-audit --no-fund

# Copy source code
COPY . .

# Create non-root user for security
RUN addgroup -g 1001 -S nodejs && \
    adduser -S nodejs -u 1001

# Change ownership
RUN chown -R nodejs:nodejs /app
USER nodejs

EXPOSE 5001

ENV NODE_ENV=production

CMD ["npm", "start"]