/**
 * Fake api.figma.com for tests. Response shapes follow Figma's published API types:
 * https://github.com/figma/rest-api-spec/blob/main/dist/api_types.ts
 */

const file = (key: string) => ({
  name: `File ${key}`,
  version: '42',
  lastModified: '2026-01-02T03:04:05Z',
  schemaVersion: 0,
  components: { '1:3': { key: 'c1', name: 'Button', description: '' } },
  styles: { '9:1': { key: 's1', name: 'Color/Primary 500', styleType: 'FILL', description: '' } },
  document: {
    id: '0:0', name: 'Document', type: 'DOCUMENT',
    children: [{
      id: '1:1', name: 'Page 1', type: 'CANVAS',
      children: [
        { id: '1:2', name: 'Card', type: 'FRAME', children: [] },
        { id: '1:3', name: 'Button', type: 'COMPONENT', exportSettings: [{ format: 'SVG' }] },
        { id: '1:4', name: 'Button label', type: 'TEXT', characters: 'OK' },
      ],
    }],
  },
});

const shadow = (type: string, visible = true) => ({
  type, visible, blendMode: 'NORMAL', radius: 8, spread: 1, offset: { x: 0, y: 4 }, color: { r: 0, g: 0, b: 0, a: 0.25 },
});
const solid = { type: 'SOLID', blendMode: 'NORMAL', color: { r: 1, g: 0.4, b: 0, a: 1 } };

/** Published styles, each with the node that holds its value. */
export const styles = [
  { node_id: '9:1', name: 'Color/Primary 500', style_type: 'FILL', node: { fills: [solid] } },
  { node_id: '9:2', name: 'Overlay', style_type: 'FILL', node: { fills: [{ ...solid, opacity: 0.5 }] } },
  { node_id: '9:3', name: 'Sunset', style_type: 'FILL', node: { fills: [{ type: 'GRADIENT_LINEAR', gradientStops: [] }] } },
  { node_id: '9:4', name: 'Heading', style_type: 'TEXT', node: { style: { fontFamily: 'Inter', fontWeight: 700, fontSize: 24, lineHeightPx: 29.045 } } },
  { node_id: '9:5', name: 'Elevation', style_type: 'EFFECT', node: { effects: [shadow('DROP_SHADOW'), shadow('INNER_SHADOW'), shadow('DROP_SHADOW', false)] } },
  { node_id: '9:6', name: 'Frosted', style_type: 'EFFECT', node: { effects: [{ type: 'BACKGROUND_BLUR', visible: true, radius: 12 }] } },
  { node_id: '9:7', name: 'Columns', style_type: 'GRID', node: { layoutGrids: [] } },
];

const components = [
  {
    key: 'c1', file_key: 'FILE', node_id: '1:3', name: 'Button', description: 'Main button',
    containing_frame: { nodeId: '1:2', name: 'Card', pageId: '1:1', pageName: 'Page 1' },
  },
  {
    key: 'c2', file_key: 'FILE', node_id: '1:5', name: 'State=Hover', description: '',
    containing_frame: { nodeId: '1:6', name: 'Chip', pageId: '1:1', pageName: 'Page 1', containingComponentSet: { nodeId: '1:6', name: 'Chip' } },
  },
];

function route(url: URL): unknown {
  const ids = url.searchParams.get('ids')?.split(',') ?? [];
  const [, resource, key, sub] = url.pathname.replace('/v1', '').split('/');

  switch (`${resource}/${sub ?? ''}`) {
    case 'me/': return { id: 'u1', handle: 'dana', img_url: '', email: 'dana@example.test' };
    case 'files/': return file(key);
    case 'files/styles': return { status: 200, error: false, meta: { styles: styles.map(({ node, ...style }) => ({ key: `k${style.node_id}`, file_key: key, description: '', ...style })) } };
    case 'files/components': return { status: 200, error: false, meta: { components } };
    // Image fills used in the file, not rendered nodes
    case 'files/images': return { status: 200, error: false, meta: { images: { ref1: 'https://img.example.test/fill' } } };
    case 'files/nodes': return {
      nodes: Object.fromEntries(ids.map(id => [id, {
        document: { id, name: `Node ${id}`, type: 'FRAME', children: [], ...styles.find(s => s.node_id === id)?.node },
        components: {},
        styles: {},
      }])),
    };
    // A null URL means Figma could not render that node
    case 'images/': return { err: null, images: Object.fromEntries(ids.map(id => [id, id === '4:04' ? null : `https://img.example.test/${id}`])) };
    case 'teams/projects': return key === 'forbidden' ? undefined : { name: `Team ${key}`, projects: [{ id: `${key}-p1`, name: 'Web' }, { id: 'private', name: 'Private' }] };
    case 'projects/files': return key === 'private' ? undefined : { name: 'Web', files: [{ key: `file-${key}`, name: 'Home', thumbnail_url: 'https://img.example.test/thumb', last_modified: '2026-01-02T03:04:05Z' }] };
    default: return undefined;
  }
}

/** Every Figma URL requested since the last reset, resolved the way fetch would. */
export const requests: string[] = [];

export const fakeFigmaFetch = (async (input: string) => {
  const url = new URL(input);
  requests.push(decodeURIComponent(url.pathname + url.search));
  const body = route(url);
  return body === undefined
    ? new Response(JSON.stringify({ status: 403, err: 'Forbidden' }), { status: 403 })
    : new Response(JSON.stringify(body), { status: 200 });
}) as typeof fetch;
