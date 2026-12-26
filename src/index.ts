/**
 * MCP HTTP server entry point: loads configuration, creates the Figma client and starts listening.
 *
 * Tools live in tools.ts and the HTTP layer in http-server.ts.
 */

// Load .env file at runtime (must be first)
import 'dotenv/config';

import { createFigmaClient } from './figma-client.js';
import {
  host,
  httpServer,
  mcpPath,
  port,
  SERVER_RATE_LIMIT_BURST,
  SERVER_RATE_LIMIT_RPS,
  serverRateLimiter,
} from './http-server.js';
import { logger } from './logger.js';

// Create the Figma client. Without a token the server still starts, and tools report the missing token.
try {
  const figmaClient = createFigmaClient();
  logger.info('Figma client initialized successfully');
  
  // Log the token's user for debugging
  figmaClient.getTokenInfo().then(info => {
    if (info.error) {
      logger.warn({ error: info.error }, 'Failed to fetch token info');
    } else {
      logger.info({ user: info.user?.handle, userId: info.user?.id }, 'Figma token user');
    }
  }).catch(err => {
    logger.warn({ error: String(err) }, 'Token info fetch failed');
  });
} catch (error) {
  logger.warn({ error: error instanceof Error ? error.message : String(error) }, 'Figma client not initialized');
}

httpServer.listen(port, host, () => {
  logger.info({ host, port, mcpPath }, 'Figma MCP HTTP server listening');
  logger.info({ path: '/health' }, 'Health check endpoint');
  logger.info({ path: '/rate-limit-status' }, 'Rate limit status endpoint');
  logger.info({ path: mcpPath }, 'MCP endpoint');
  logger.info({ rps: SERVER_RATE_LIMIT_RPS, burst: SERVER_RATE_LIMIT_BURST }, 'Server rate limit config');
});

// Graceful shutdown
async function shutdown(signal: string) {
  logger.info({ signal }, 'Shutting down gracefully...');
  serverRateLimiter.shutdown();
  httpServer.close(() => {
    logger.info('HTTP server closed');
    process.exit(0);
  });
  
  // Force close after 10 seconds
  setTimeout(() => {
    logger.error('Forced shutdown after timeout');
    process.exit(1);
  }, 10000);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
