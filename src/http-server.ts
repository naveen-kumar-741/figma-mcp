/**
 * HTTP layer: health check, authentication, rate limiting and the MCP endpoint.
 *
 * Importing this module does not start listening; index.ts does that.
 */

import http from 'node:http';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { logger } from './logger.js';
import { ServerRateLimiter } from './server-rate-limiter.js';
import { createFigmaMcpServer } from './tools.js';

const mcpHandler = createMcpHandler(() => createFigmaMcpServer());

export const port = Number(process.env.PORT ?? 3000);
export const host = process.env.HOST ?? '127.0.0.1';
export const mcpPath = process.env.MCP_PATH ?? '/mcp';

// ============================================================================
// Server-Side Rate Limiter (Per-Client)
// ============================================================================

// Rate limiter instance (configurable via env)
export const SERVER_RATE_LIMIT_RPS = Number(process.env.MCP_RATE_LIMIT_RPS ?? 10);
export const SERVER_RATE_LIMIT_BURST = Number(process.env.MCP_RATE_LIMIT_BURST ?? 10);
export const serverRateLimiter = new ServerRateLimiter(SERVER_RATE_LIMIT_RPS, SERVER_RATE_LIMIT_BURST);

// HTTP Server Authentication
const MCP_API_KEY = process.env.MCP_API_KEY; // Optional: set to enable auth
const MCP_ALLOWED_IPS = process.env.MCP_ALLOWED_IPS?.split(',').map(ip => ip.trim()).filter(Boolean) || [];

function getClientIdentifier(req: http.IncomingMessage): string {
  // Use API key if available, otherwise IP
  const authHeader = req.headers['authorization'];
  const apiKeyHeader = req.headers['x-api-key'];
  
  if (authHeader?.startsWith('Bearer ')) {
    return `apikey:${authHeader.slice(7).slice(0, 8)}...`; // Partial for logging
  }
  if (apiKeyHeader) {
    return `apikey:${apiKeyHeader.slice(0, 8)}...`;
  }
  
  const forwardedFor = req.headers['x-forwarded-for'];
  const ip = (Array.isArray(forwardedFor) ? forwardedFor[0] : forwardedFor?.split(',')[0])?.trim()
    || req.socket.remoteAddress 
    || 'unknown';
  return `ip:${ip}`;
}

function authenticateRequest(req: http.IncomingMessage): { authorized: boolean; error?: string } {
  // IP allowlist check
  const forwardedFor = req.headers['x-forwarded-for'];
  const clientIp = (Array.isArray(forwardedFor) ? forwardedFor[0] : forwardedFor?.split(',')[0])?.trim()
    || req.socket.remoteAddress 
    || 'unknown';
  
  if (MCP_ALLOWED_IPS.length > 0 && !MCP_ALLOWED_IPS.includes(clientIp)) {
    return { authorized: false, error: `IP ${clientIp} not allowed` };
  }

  // API Key check (Bearer token or custom header)
  if (MCP_API_KEY) {
    const authHeader = req.headers['authorization'];
    const apiKeyHeader = req.headers['x-api-key'];
    
    const providedKey = authHeader?.startsWith('Bearer ') 
      ? authHeader.slice(7) 
      : apiKeyHeader;
    
    if (!providedKey || providedKey !== MCP_API_KEY) {
      return { authorized: false, error: 'Invalid or missing API key' };
    }
  }

  return { authorized: true };
}

async function readRequestBody(req: http.IncomingMessage): Promise<Buffer | undefined> {
  if (req.method === 'GET' || req.method === 'HEAD') {
    return undefined;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

// Generate unique request ID
function generateRequestId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
}

async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const startTime = Date.now();
  const requestId = generateRequestId();

  // The request target and Host header come from the client and may not form a valid URL
  let url: URL;
  try {
    url = new URL(req.url ?? '/', `http://${req.headers.host ?? `${host}:${port}`}`);
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json', 'X-Request-ID': requestId });
    res.end(JSON.stringify({ error: 'Bad Request', message: 'Invalid request URL' }));
    logger.warn({ requestId, method: req.method, statusCode: 400 }, 'Invalid request URL');
    return;
  }

  const clientIp = (Array.isArray(req.headers['x-forwarded-for']) ? req.headers['x-forwarded-for'][0] : req.headers['x-forwarded-for']?.split(',')[0])?.trim()
    || req.socket.remoteAddress 
    || 'unknown';

  // Create child logger with request context
  const reqLogger = logger.child({ 
    requestId,
    method: req.method,
    path: url.pathname,
    ip: clientIp,
    userAgent: req.headers['user-agent'],
  });

  // Add request ID to response headers for tracing
  res.setHeader('X-Request-ID', requestId);

  // Log incoming request
  reqLogger.info('Incoming request');

  // Health check endpoint (no auth, no rate limit)
  if (url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'X-Request-ID': requestId });
    res.end(JSON.stringify({ 
      status: 'ok', 
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      version: '1.0.0',
    }));
    reqLogger.info({ statusCode: 200, durationMs: Date.now() - startTime }, 'Request completed');
    return;
  }

  // Rate limit status endpoint (requires auth if enabled, but no rate limit)
  if (url.pathname === '/rate-limit-status') {
    const auth = authenticateRequest(req);
    if (!auth.authorized) {
      res.writeHead(401, { 
        'Content-Type': 'application/json',
        'WWW-Authenticate': 'Bearer realm="figma-mcp"',
        'X-Request-ID': requestId,
      });
      res.end(JSON.stringify({ error: 'Unauthorized', message: auth.error }));
      reqLogger.warn({ statusCode: 401, durationMs: Date.now() - startTime, error: auth.error }, 'Request unauthorized');
      return;
    }
    const clientId = getClientIdentifier(req);
    const status = serverRateLimiter.getStatus(clientId);
    res.writeHead(200, { 'Content-Type': 'application/json', 'X-Request-ID': requestId });
    res.end(JSON.stringify({
      clientId,
      limit: SERVER_RATE_LIMIT_BURST,
      remaining: status.remaining,
      resetInMs: status.resetInMs,
      requestsPerSecond: SERVER_RATE_LIMIT_RPS,
    }));
    reqLogger.info({ statusCode: 200, durationMs: Date.now() - startTime }, 'Request completed');
    return;
  }

  if (url.pathname !== mcpPath) {
    res.writeHead(404, { 'Content-Type': 'application/json', 'X-Request-ID': requestId });
    res.end(JSON.stringify({ error: 'Not Found' }));
    reqLogger.warn({ statusCode: 404, durationMs: Date.now() - startTime }, 'Request not found');
    return;
  }

  // Authentication check
  const auth = authenticateRequest(req);
  if (!auth.authorized) {
    res.writeHead(401, { 
      'Content-Type': 'application/json',
      'WWW-Authenticate': 'Bearer realm="figma-mcp"',
      'X-Request-ID': requestId,
    });
    res.end(JSON.stringify({ error: 'Unauthorized', message: auth.error }));
    reqLogger.warn({ statusCode: 401, durationMs: Date.now() - startTime, error: auth.error }, 'Request unauthorized');
    return;
  }

  // Rate limiting check (per client)
  const clientId = getClientIdentifier(req);
  const rateLimit = serverRateLimiter.tryConsume(clientId);
  
  // Set rate limit headers on all responses
  res.setHeader('X-RateLimit-Limit', SERVER_RATE_LIMIT_BURST.toString());
  res.setHeader('X-RateLimit-Remaining', rateLimit.remaining.toString());
  res.setHeader('X-RateLimit-Reset', Math.ceil((Date.now() + rateLimit.resetInMs) / 1000).toString());
  
  if (!rateLimit.allowed) {
    res.writeHead(429, { 
      'Content-Type': 'application/json',
      'Retry-After': Math.ceil(rateLimit.resetInMs / 1000).toString(),
      'X-RateLimit-Limit': SERVER_RATE_LIMIT_BURST.toString(),
      'X-RateLimit-Remaining': '0',
      'X-RateLimit-Reset': Math.ceil((Date.now() + rateLimit.resetInMs) / 1000).toString(),
      'X-Request-ID': requestId,
    });
    res.end(JSON.stringify({ 
      error: 'Too Many Requests', 
      message: `Rate limit exceeded. Try again in ${Math.ceil(rateLimit.resetInMs / 1000)} seconds.`,
      retryAfter: Math.ceil(rateLimit.resetInMs / 1000),
    }));
    reqLogger.warn({ statusCode: 429, durationMs: Date.now() - startTime, retryAfter: rateLimit.resetInMs }, 'Rate limit exceeded');
    return;
  }

  try {
    const body = await readRequestBody(req);
    
    // Parse and log MCP request (JSON-RPC)
    if (body && body.length > 0) {
      try {
        const parsed = JSON.parse(body.toString('utf-8'));
        if (parsed && typeof parsed === 'object') {
          // Log MCP request (debug level, sanitized)
          reqLogger.debug({ 
            mcpMethod: parsed.method, 
            mcpId: parsed.id,
            // Don't log full params as they may be large
            hasParams: !!parsed.params,
          }, 'MCP request');
        }
      } catch {
        // Not JSON, skip MCP logging
      }
    }

    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (value !== undefined) {
        headers.set(key, Array.isArray(value) ? value.join(', ') : value);
      }
    }

    const webRequest = new Request(url.toString(), {
      method: req.method ?? 'POST',
      headers,
      body: body && body.length > 0 ? new Uint8Array(body) : undefined,
    });

    const webResponse = await mcpHandler.fetch(webRequest);

    // Add request ID to response headers
    res.setHeader('X-Request-ID', requestId);
    
    res.statusCode = webResponse.status;
    webResponse.headers.forEach((value: string, key: string) => {
      res.setHeader(key, value);
    });

    // Capture response body for logging
    let responseBody: Buffer | null = null;
    if (webResponse.body) {
      const reader = webResponse.body.getReader();
      const chunks: Buffer[] = [];
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        // Convert Uint8Array to Buffer
        const buffer = Buffer.from(value);
        chunks.push(buffer);
        res.write(buffer);
      }
      if (chunks.length > 0) {
        responseBody = Buffer.concat(chunks);
      }
    }
    res.end();
    
    // Log MCP response (debug level)
    if (responseBody && responseBody.length > 0) {
      try {
        const parsedResponse = JSON.parse(responseBody.toString('utf-8'));
        if (parsedResponse && typeof parsedResponse === 'object') {
          reqLogger.debug({ 
            mcpId: parsedResponse.id,
            mcpResult: parsedResponse.result ? 'present' : undefined,
            mcpError: parsedResponse.error ? {
              code: parsedResponse.error.code,
              message: parsedResponse.error.message,
            } : undefined,
          }, 'MCP response');
        }
      } catch {
        // Not JSON, skip
      }
    }
    
    // Log successful response
    const durationMs = Date.now() - startTime;
    reqLogger.info({ statusCode: res.statusCode, durationMs }, 'Request completed');
  } catch (err) {
    const durationMs = Date.now() - startTime;
    reqLogger.error({ err: err instanceof Error ? err.message : String(err), durationMs }, 'MCP HTTP transport error');
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json', 'X-Request-ID': requestId });
      res.end(JSON.stringify({ error: 'Internal Server Error' }));
    } else {
      res.end();
    }
  }
}

export const httpServer = http.createServer((req, res) => {
  // An uncaught rejection here would end the process, so no request may cause one
  handleRequest(req, res).catch((err) => {
    logger.error({ err: err instanceof Error ? err.message : String(err) }, 'Unhandled request error');
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Internal Server Error' }));
  });
});
