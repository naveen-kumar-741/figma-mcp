/**
 * Runs the real MCP tools through the SDK, against a fake Figma API.
 */
import { createMcpHandler } from '@modelcontextprotocol/server';
import { createFigmaClient } from '../src/figma-client.js';
import { closePersistentCache, getPersistentCache } from '../src/persistent-cache.js';
import { createFigmaMcpServer } from '../src/tools.js';
import { fakeFigmaFetch, requests, styles } from './figma-api-mock.js';

const mcp = createMcpHandler(() => createFigmaMcpServer());

async function rpc(method: string, params: object = {}, id: string | number = 1): Promise<any> {
  const response = await mcp.fetch(new Request('http://localhost/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  }));
  const text = await response.text();
  const data = text.split('\n').find(line => line.startsWith('data: {'))?.slice(6) ?? text;
  return JSON.parse(data).result;
}

async function callTool(name: string, args: object = {}, id: string | number = 1) {
  const result = await rpc('tools/call', { name, arguments: args }, id);
  const text: string = result.content[0].text;
  return { isError: result.isError, text, data: text.startsWith('{') ? JSON.parse(text) : undefined };
}

const realFetch = global.fetch;

beforeAll(() => {
  getPersistentCache({ dbPath: ':memory:' }); // Keep the user's own cache out of the tests
  global.fetch = fakeFigmaFetch;
  createFigmaClient('test-token');
});

afterAll(() => {
  global.fetch = realFetch;
  closePersistentCache();
});

beforeEach(() => {
  requests.length = 0;
});

describe('Tool registration', () => {
  it('advertises a description for every tool', async () => {
    const { tools } = await rpc('tools/list');
    expect(tools).toHaveLength(15);
    expect(tools.filter((t: any) => !t.description)).toEqual([]);
  });

  it('advertises the parameters of each tool', async () => {
    const { tools } = await rpc('tools/list');
    const schema = (name: string) => tools.find((t: any) => t.name === name).inputSchema;
    expect(schema('figma_get_node_context').required).toEqual(['fileKey', 'nodeId']);
    expect(schema('figma_get_node_context').properties.depth).toMatchObject({ type: 'integer', minimum: 1, maximum: 10 });
    expect(schema('figma_search_design').required).toEqual(['query', 'fileKey']);
    expect(schema('figma_list_all_files').required).toEqual(['teamIds']);
  });

  it.each([
    ['a missing fileKey', 'figma_get_file_overview', {}, 'fileKey'],
    ['a depth above the maximum', 'figma_get_node_context', { fileKey: 'FILE', nodeId: '1:2', depth: 9999 }, 'depth'],
    ['an unknown format', 'figma_get_screenshot', { fileKey: 'FILE', selection: ['1:2'], format: 'bmp' }, 'format'],
  ])('rejects %s without calling Figma', async (_case, tool, args, field) => {
    const { isError, text } = await callTool(tool, args);
    expect(isError).toBe(true);
    expect(text).toContain('Input validation error');
    expect(text).toContain(field);
    expect(requests).toEqual([]);
  });

  it.each([0, 1, 'abc'])('passes arguments through for request ID %p', async (id) => {
    const { data } = await callTool('figma_get_file_overview', { fileKey: 'FILE' }, id);
    expect(data).toMatchObject({ success: true, fileKey: 'FILE', name: 'File FILE' });
  });

  it('keeps the arguments of concurrent calls with the same request ID apart', async () => {
    const keys = Array.from({ length: 10 }, (_, i) => `FILE${i}`);
    const results = await Promise.all(keys.map(fileKey => callTool('figma_get_file_overview', { fileKey }, 7)));
    expect(results.map(r => r.data.name)).toEqual(keys.map(k => `File ${k}`));
  });
});

describe('figma_get_screenshot', () => {
  it('renders nodes through the image endpoint', async () => {
    const { data } = await callTool('figma_get_screenshot', { fileKey: 'FILE', selection: ['1-2', '1:3'] });
    expect(data.images).toEqual([
      { nodeId: '1:2', url: 'https://img.example.test/1:2' },
      { nodeId: '1:3', url: 'https://img.example.test/1:3' },
    ]);
    expect(requests).toEqual(['/v1/images/FILE?ids=1:2,1:3&format=png&scale=2&use_absolute_bounds=true']);
  });

  it('reports an error when no node could be rendered', async () => {
    const { isError, data } = await callTool('figma_get_screenshot', { fileKey: 'FILE', selection: ['4:04'] });
    expect(isError).toBe(true);
    expect(data.error).toContain('No images generated');
  });
});

describe('figma_get_assets', () => {
  it('exports the given nodes and leaves out ones that failed to render', async () => {
    const { data } = await callTool('figma_get_assets', { fileKey: 'FILE', ids: ['1-3', '4:04'] });
    expect(data).toMatchObject({ count: 1, requested: 2 });
    expect(data.assets).toEqual([{ nodeId: '1:3', url: 'https://img.example.test/1:3', format: 'svg', scale: 1 }]);
  });

  it('finds nodes with export settings when no ids are given', async () => {
    const { data } = await callTool('figma_get_assets', { fileKey: 'FILE' });
    expect(data.assets.map((a: any) => a.nodeId)).toEqual(['1:3']);
    expect(requests[1]).toBe('/v1/images/FILE?ids=1:3&format=svg&scale=1');
  });
});

describe('figma_get_design_tokens', () => {
  it('returns the value of each style as JSON', async () => {
    const { data } = await callTool('figma_get_design_tokens', { fileKey: 'FILE' });
    expect(data.count).toBe(styles.length);
    expect(Object.fromEntries(Object.entries<any>(data.tokens).map(([name, t]) => [name, t.value]))).toEqual({
      'Color/Primary 500': '#ff6600',
      Overlay: 'rgba(255, 102, 0, 0.5)',
      Sunset: null,
      Heading: '700 24px/29.05px "Inter"',
      Elevation: '0px 4px 8px 1px rgba(0, 0, 0, 0.25), inset 0px 4px 8px 1px rgba(0, 0, 0, 0.25)',
      Frosted: 'blur(12px)',
      Columns: null,
    });
  });

  it.each([['css', '--'], ['scss', '$']])('writes valid %s declarations', async (format, prefix) => {
    const { data } = await callTool('figma_get_design_tokens', { fileKey: 'FILE', format, tokenTypes: ['color'] });
    expect(data.tokens.split('\n')).toEqual([
      `${prefix}Color-Primary-500: #ff6600;`,
      `${prefix}Overlay: rgba(255, 102, 0, 0.5);`,
      `/* ${prefix}Sunset: no single CSS value */`,
    ]);
  });

  it('only looks up the styles that were asked for', async () => {
    const { data } = await callTool('figma_get_design_tokens', { fileKey: 'FILE', tokenTypes: ['text'] });
    expect(Object.keys(data.tokens)).toEqual(['Heading']);
    expect(requests).toEqual(['/v1/files/FILE/styles', '/v1/files/FILE/nodes?ids=9:4&depth=1']);
  });
});

describe('figma_get_components', () => {
  it('returns node IDs, frames and component sets', async () => {
    const { data } = await callTool('figma_get_components', { fileKey: 'FILE' });
    expect(data.components).toEqual([
      { key: 'c1', name: 'Button', description: 'Main button', nodeId: '1:3', containingFrame: { id: '1:2', name: 'Card' } },
      { key: 'c2', name: 'State=Hover', description: '', nodeId: '1:5', componentSetId: '1:6', containingFrame: { id: '1:6', name: 'Chip' } },
    ]);
  });

  it('leaves out variants when asked', async () => {
    const { data } = await callTool('figma_get_components', { fileKey: 'FILE', includeVariants: false });
    expect(data.components.map((c: any) => c.key)).toEqual(['c1']);
  });
});

describe('Listing files', () => {
  const home = { name: 'Home', lastModified: '2026-01-02T03:04:05Z', thumbnailUrl: 'https://img.example.test/thumb' };

  it('figma_list_files lists the files of a project', async () => {
    const { data } = await callTool('figma_list_files', { projectId: 'A-p1' });
    expect(data).toEqual({ success: true, files: [{ key: 'file-A-p1', ...home }], count: 1 });
  });

  it('figma_list_all_files lists the files of every team and reports what it could not read', async () => {
    const { data } = await callTool('figma_list_all_files', { teamIds: ['A', 'forbidden', 'B'] });
    expect(data.files).toEqual(['A', 'B'].map(team => ({
      key: `file-${team}-p1`, ...home, teamId: team, teamName: `Team ${team}`, projectId: `${team}-p1`, projectName: 'Web',
    })));
    expect(data).toMatchObject({ count: 2, teamsScanned: 2 });
    expect(data.skipped).toEqual([
      { teamId: 'A', projectId: 'private', error: 'Forbidden' },
      { teamId: 'forbidden', error: 'Forbidden' },
      { teamId: 'B', projectId: 'private', error: 'Forbidden' },
    ]);
  });

  it('figma_list_all_files fails when no team could be read', async () => {
    const { isError, data } = await callTool('figma_list_all_files', { teamIds: ['forbidden'] });
    expect(isError).toBe(true);
    expect(data.error).toContain('Figma API error (403)');
  });
});

describe('Remaining tools', () => {
  it('figma_sync counts nodes, components, styles and pages', async () => {
    const { data } = await callTool('figma_sync', { fileKey: 'FILE' });
    expect(data.stats).toEqual({ totalNodes: 5, components: 1, styles: 1, pages: 1 });
  });

  it('figma_search_design filters by type', async () => {
    const { data } = await callTool('figma_search_design', { fileKey: 'FILE', query: 'button', type: 'component' });
    expect(data.results).toEqual([{ id: '1:3', name: 'Button', type: 'COMPONENT', path: 'Document > Page 1 > Button' }]);
  });

  it('figma_get_node_context accepts URL-style node IDs', async () => {
    const { data } = await callTool('figma_get_node_context', { fileKey: 'FILE', nodeId: '1-2' });
    expect(data.node.id).toBe('1:2');
  });

  it.each([
    ['figma_get_page_context', { fileKey: 'FILE', pageId: '1:1' }],
    ['figma_get_sync_status', { fileKey: 'FILE' }],
    ['figma_get_rate_limit_status', {}],
    ['figma_get_cache_status', {}],
    ['figma_clear_cache', {}],
  ])('%s succeeds', async (tool, args) => {
    const { isError, data } = await callTool(tool, args);
    expect(isError).toBe(false);
    expect(data.success).toBe(true);
  });
});
