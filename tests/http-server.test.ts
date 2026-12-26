/**
 * Runs the real HTTP server on a free local port, against a fake Figma API.
 */
import net, { type AddressInfo } from 'node:net';
import { createFigmaClient } from '../src/figma-client.js';
import { httpServer, serverRateLimiter } from '../src/http-server.js';
import { closePersistentCache, getPersistentCache } from '../src/persistent-cache.js';
import { fakeFigmaFetch } from './figma-api-mock.js';

const realFetch = global.fetch;
let port: number;

beforeAll(async () => {
  getPersistentCache({ dbPath: ':memory:' }); // Keep the user's own cache out of the tests
  createFigmaClient('test-token');
  // Only Figma is faked; requests to the server under test are real
  global.fetch = ((input: string, init?: RequestInit) =>
    String(input).startsWith('https://api.figma.com/') ? fakeFigmaFetch(input, init) : realFetch(input, init)) as typeof fetch;
  await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve));
  port = (httpServer.address() as AddressInfo).port;
});

afterAll(async () => {
  global.fetch = realFetch;
  serverRateLimiter.shutdown();
  httpServer.closeAllConnections();
  await new Promise(resolve => httpServer.close(resolve));
  closePersistentCache();
});

// fetch refuses to send malformed requests, so write them to the socket
function sendRaw(request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let response = '';
    const socket = net.connect(port, '127.0.0.1', () => socket.write(request));
    socket.on('data', chunk => { response += chunk; });
    socket.on('end', () => resolve(response));
    socket.on('error', reject);
  });
}

async function postMcp(body: unknown): Promise<any> {
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  });
  const data = (await response.text()).split('\n').find(line => line.startsWith('data: {'))!.slice(6);
  return JSON.parse(JSON.parse(data).result.content[0].text);
}

const overviewCall = (id: number, fileKey: string) => ({
  jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'figma_get_file_overview', arguments: { fileKey } },
});

describe('HTTP server', () => {
  it.each([
    ['request target', 'GET // HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n'],
    ['Host header', 'GET / HTTP/1.1\r\nHost: [\r\nConnection: close\r\n\r\n'],
  ])('answers an invalid %s with 400 and keeps running', async (_case, request) => {
    expect(await sendRaw(request)).toMatch(/^HTTP\/1\.1 400 /);
    expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
  });

  it('runs a tool call end to end', async () => {
    expect(await postMcp(overviewCall(0, 'FILE'))).toMatchObject({ success: true, fileKey: 'FILE', name: 'File FILE' });
  });

  it('does not reuse the arguments of an earlier call with the same request ID', async () => {
    await postMcp(overviewCall(7, 'ALICE'));
    expect(await postMcp([overviewCall(7, 'BOB')])).toMatchObject({ success: true, fileKey: 'BOB' });
  });
});
