/**
 * Checks who the real HTTP server lets in, for different access settings.
 */
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { jest } from '@jest/globals';

const settings = ['MCP_ALLOWED_IPS', 'MCP_API_KEY', 'MCP_RATE_LIMIT_BURST', 'MCP_RATE_LIMIT_RPS'];
let stop: () => Promise<unknown> = async () => {};

// The server reads its settings when it is imported, so load a fresh copy each time
async function startServer(env: Record<string, string>) {
  for (const name of settings) delete process.env[name];
  Object.assign(process.env, env);
  jest.resetModules();
  const { httpServer, serverRateLimiter }: { httpServer: http.Server; serverRateLimiter: { shutdown(): void } } =
    await import('../src/http-server.js');
  await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  stop = () => {
    serverRateLimiter.shutdown();
    httpServer.closeAllConnections();
    return new Promise(resolve => httpServer.close(resolve));
  };
  const url = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;

  return {
    listTools: async (headers: Record<string, string> = {}) => (await fetch(`${url}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })).status,
    rateLimitStatus: async (headers: Record<string, string>): Promise<any> =>
      (await fetch(`${url}/rate-limit-status`, { headers })).json(),
  };
}

afterEach(() => stop());
afterAll(() => { for (const name of settings) delete process.env[name]; });

describe('IP allowlist', () => {
  it('ignores a forged X-Forwarded-For', async () => {
    const server = await startServer({ MCP_ALLOWED_IPS: '10.9.9.9' });
    expect(await server.listTools()).toBe(401);
    expect(await server.listTools({ 'X-Forwarded-For': '10.9.9.9' })).toBe(401);
  });

  it('lets in a client inside an allowed range, whatever X-Forwarded-For says', async () => {
    const server = await startServer({ MCP_ALLOWED_IPS: '10.0.0.0/8,127.0.0.0/8' });
    expect(await server.listTools()).toBe(200);
    expect(await server.listTools({ 'X-Forwarded-For': '8.8.8.8' })).toBe(200);
  });

  it('keeps everyone out when its only entry is invalid', async () => {
    const server = await startServer({ MCP_ALLOWED_IPS: '127.0.0.1/' });
    expect(await server.listTools()).toBe(401);
  });
});

describe('Rate limit', () => {
  it('counts a client once, however many X-Forwarded-For values it sends', async () => {
    const server = await startServer({ MCP_RATE_LIMIT_BURST: '2', MCP_RATE_LIMIT_RPS: '0.01' });
    const statuses = [];
    for (let i = 1; i <= 4; i++) statuses.push(await server.listTools({ 'X-Forwarded-For': `1.1.1.${i}` }));
    expect(statuses).toEqual([200, 200, 429, 429]);
    expect((await server.rateLimitStatus({ 'X-Forwarded-For': '1.1.1.9' })).clientId).toBe('ip:127.0.0.1');
  });

  it('ignores API keys when none is configured', async () => {
    const server = await startServer({ MCP_RATE_LIMIT_BURST: '2', MCP_RATE_LIMIT_RPS: '0.01' });
    const statuses = [];
    for (const headers of [{ Authorization: 'Bearer fake-1' }, { Authorization: 'Bearer fake-2' }, { 'X-API-Key': 'fake-3' }, { 'X-API-Key': 'fake-4' }]) {
      statuses.push(await server.listTools(headers as Record<string, string>));
    }
    expect(statuses).toEqual([200, 200, 429, 429]);
  });

  it('counts by API key when one is configured', async () => {
    const server = await startServer({ MCP_API_KEY: 'test-key-123' });
    expect((await server.rateLimitStatus({ 'X-API-Key': 'test-key-123' })).clientId).toBe('apikey:test-key...');
  });
});
