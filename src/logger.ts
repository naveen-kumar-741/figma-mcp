import pino from 'pino';

// Main server logger
export const logger = pino({
  name: 'figma-mcp-server',
  level: process.env.MCP_LOG_LEVEL || 'info',
  transport: process.env.NODE_ENV !== 'production' ? {
    target: 'pino-pretty',
    options: { colorize: true, translateTime: 'HH:MM:ss Z', ignore: 'pid,hostname' },
  } : undefined,
});
