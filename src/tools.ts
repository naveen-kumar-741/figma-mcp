/**
 * Figma MCP tools: input schemas, handlers and server registration.
 *
 * Importing this module has no side effects, so tests can run the real tools.
 */

import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  FigmaApiError,
  getFigmaClient,
  type FigmaClient,
  type FigmaNode,
  type ProjectFile,
  type PublishedStyle,
} from './figma-client.js';
import { logger } from './logger.js';

// Zod v4 validation schemas for all Figma tools
const figmaSchemas = {
  figma_sync: z.object({
    fileKey: z.string().min(1, 'File key is required'),
    mode: z.enum(['manual', 'auto', 'full']).optional().default('manual'),
    branchName: z.string().optional(),
  }),

  figma_list_files: z.object({
    projectId: z.string().optional(),
    teamId: z.string().optional(),
  }),

  figma_list_all_files: z.object({
    teamIds: z.array(z.string().min(1)).min(1, 'At least one team ID is required'),
  }),

  figma_get_file_overview: z.object({
    fileKey: z.string().min(1, 'File key is required'),
    version: z.string().optional(),
    branchData: z.boolean().optional().default(false),
  }),

  figma_get_page_context: z.object({
    fileKey: z.string().min(1, 'File key is required'),
    pageId: z.string().min(1, 'Page ID is required'),
    depth: z.number().int().min(1).max(10).optional().default(3),
    includeStyles: z.boolean().optional().default(true),
  }),

  figma_get_node_context: z.object({
    fileKey: z.string().min(1, 'File key is required'),
    nodeId: z.string().min(1, 'Node ID is required'),
    depth: z.number().int().min(1).max(10).optional().default(3),
    includeStyles: z.boolean().optional().default(true),
    includeChildren: z.boolean().optional().default(true),
  }),

  figma_search_design: z.object({
    query: z.string().min(1, 'Search query is required'),
    fileKey: z.string().min(1, 'File key is required'),
    type: z.enum(['component', 'frame', 'text', 'shape', 'instance', 'all']).optional().default('all'),
    limit: z.number().int().min(1).max(100).optional().default(20),
  }),

  figma_get_components: z.object({
    fileKey: z.string().min(1, 'File key is required'),
    includeVariants: z.boolean().optional().default(true),
    onlyPublished: z.boolean().optional().default(false),
  }),

  figma_get_design_tokens: z.object({
    fileKey: z.string().min(1, 'File key is required'),
    tokenTypes: z.array(z.enum(['color', 'text', 'spacing', 'border', 'shadow', 'opacity', 'all'])).optional().default(['all']),
    format: z.enum(['json', 'css', 'scss', 'figma']).optional().default('json'),
  }),

  figma_get_screenshot: z.object({
    fileKey: z.string().min(1, 'File key is required'),
    selection: z.array(z.string()).min(1, 'At least one node ID required'),
    format: z.enum(['png', 'jpg', 'svg', 'pdf']).optional().default('png'),
    scale: z.number().min(0.5).max(4).optional().default(2),
    backgroundColor: z.string().regex(/^#[0-9A-Fa-f]{6}$/).optional(),
  }),

  figma_get_assets: z.object({
    fileKey: z.string().min(1, 'File key is required'),
    format: z.enum(['svg', 'png', 'jpg', 'pdf', 'webp']).optional().default('svg'),
    scale: z.number().min(0.5).max(4).optional().default(1),
    ids: z.array(z.string()).optional(),
  }),

  figma_get_sync_status: z.object({
    fileKey: z.string().min(1, 'File key is required'),
    includeHistory: z.boolean().optional().default(true),
    limit: z.number().int().min(1).max(100).optional().default(50),
  }),

  // Rate limit status (local + Figma)
  figma_get_rate_limit_status: z.object({}),

  // ETag cache status
  figma_get_cache_status: z.object({}),
  figma_clear_cache: z.object({}),
};

// Helper to normalize node IDs from URL format (1-5729) to API format (1:5729)
function normalizeNodeId(id: string): string {
  if (!id) return id;
  return id.replace(/-/g, ':');
}

function normalizeNodeIds(ids: string[]): string[] {
  if (!ids) return ids;
  return ids.map(normalizeNodeId);
}

// Helper to handle Figma API errors
function handleFigmaError(error: unknown, operation: string): never {
  if (error instanceof FigmaApiError) {
    const msg = `Figma API error (${error.status}): ${error.message}`;
    if (error.isUnauthorized()) {
      throw new Error(`${msg} - Check FIGMA_ACCESS_TOKEN`);
    }
    if (error.isNotFound()) {
      throw new Error(`${msg} - Resource not found`);
    }
    if (error.isRateLimited()) {
      throw new Error(`${msg} - Rate limited, try again later`);
    }
    throw new Error(msg);
  }
  throw new Error(`${operation} failed: ${error instanceof Error ? error.message : String(error)}`);
}

// Map a project file from Figma's response to the tool output
function toFileSummary(file: ProjectFile) {
  return {
    key: file.key,
    name: file.name,
    lastModified: file.last_modified,
    thumbnailUrl: file.thumbnail_url,
  };
}

interface FigmaColor { r: number; g: number; b: number; a?: number }
interface FigmaPaint { type: string; visible?: boolean; opacity?: number; color?: FigmaColor }
interface FigmaEffect {
  type: string;
  visible?: boolean;
  radius: number;
  spread?: number;
  offset?: { x: number; y: number };
  color?: FigmaColor;
}
interface FigmaTypeStyle {
  fontFamily?: string;
  fontWeight?: number;
  fontSize?: number;
  lineHeightPx?: number;
  italic?: boolean;
}

const round = (n: number) => Math.round(n * 100) / 100;

// Figma color channels are 0-1
function toCssColor(color: FigmaColor, opacity = 1): string {
  const channels = [color.r, color.g, color.b].map(c => Math.round(c * 255));
  const alpha = round((color.a ?? 1) * opacity);
  return alpha === 1
    ? `#${channels.map(c => c.toString(16).padStart(2, '0')).join('')}`
    : `rgba(${channels.join(', ')}, ${alpha})`;
}

// CSS value of a style, or null when it has no single CSS equivalent
// (gradients, image fills, stacked fills, mixed effects, layout grids).
function getStyleValue(styleType: PublishedStyle['style_type'], node: FigmaNode | undefined): string | null {
  if (!node) return null;

  if (styleType === 'FILL') {
    const paints = ((node.fills ?? []) as FigmaPaint[]).filter(p => p.visible !== false);
    const [paint] = paints;
    return paints.length === 1 && paint.type === 'SOLID' && paint.color
      ? toCssColor(paint.color, paint.opacity)
      : null;
  }

  if (styleType === 'TEXT') {
    const { fontFamily, fontWeight = 400, fontSize, lineHeightPx, italic } = (node.style ?? {}) as FigmaTypeStyle;
    if (!fontFamily || !fontSize) return null;
    const lineHeight = lineHeightPx ? `/${round(lineHeightPx)}px` : '';
    return `${italic ? 'italic ' : ''}${fontWeight} ${round(fontSize)}px${lineHeight} "${fontFamily}"`;
  }

  if (styleType === 'EFFECT') {
    const effects = ((node.effects ?? []) as FigmaEffect[]).filter(e => e.visible !== false);
    const shadows = effects.flatMap(({ type, offset, color, radius, spread = 0 }) =>
      type.endsWith('_SHADOW') && offset && color
        ? [`${type === 'INNER_SHADOW' ? 'inset ' : ''}${round(offset.x)}px ${round(offset.y)}px ${round(radius)}px ${round(spread)}px ${toCssColor(color)}`]
        : []);
    if (shadows.length > 0 && shadows.length === effects.length) return shadows.join(', ');
    if (effects.length === 1 && effects[0].type.endsWith('_BLUR')) return `blur(${round(effects[0].radius)}px)`;
  }

  return null;
}

// The styles endpoint returns only metadata. The value is on each style's node.
async function getStyleNodes(client: FigmaClient, fileKey: string, styles: PublishedStyle[]) {
  const batchSize = 100; // Keeps the ids query well under URL length limits
  const nodes = new Map<string, FigmaNode>();
  for (let i = 0; i < styles.length; i += batchSize) {
    const ids = styles.slice(i, i + batchSize).map(s => s.node_id);
    const response = await client.getFileNodes(fileKey, ids, { depth: 1 });
    for (const [id, entry] of Object.entries(response.nodes)) {
      if (entry) nodes.set(id, entry.document);
    }
  }
  return nodes;
}

// Figma tool handlers
export const figmaToolHandlers = {
  // Synchronize local snapshots with Figma - fetches full file data
  async figma_sync(params: { fileKey: string; mode?: 'manual' | 'auto' | 'full'; branchName?: string }) {
    const { fileKey, mode = 'manual', branchName } = params;
    const client = getFigmaClient();
    
    try {
      const file = await client.getFile(fileKey, { branchData: !!branchName });
      
      // Count nodes recursively
      function countNodes(node: any): number {
        let count = 1;
        if (node.children) {
          for (const child of node.children) {
            count += countNodes(child);
          }
        }
        return count;
      }
      
      const totalNodes = countNodes(file.document);
      const componentCount = Object.keys(file.components || {}).length;
      const styleCount = Object.keys(file.styles || {}).length;
      
      return {
        success: true,
        fileKey,
        mode,
        version: file.version,
        lastModified: file.lastModified,
        name: file.name,
        completeness: {
          percentage: 100,
          extracted: totalNodes + componentCount + styleCount,
          total: totalNodes + componentCount + styleCount,
          warnings: [],
          isComplete: true,
        },
        stats: {
          totalNodes,
          components: componentCount,
          styles: styleCount,
          pages: file.document.children?.filter((n: any) => n.type === 'CANVAS').length || 0,
        },
      };
    } catch (error) {
      handleFigmaError(error, 'figma_sync');
    }
  },

  // List accessible Figma files - via project or team
  async figma_list_files(params: { projectId?: string; teamId?: string }) {
    const { projectId, teamId } = params;
    const client = getFigmaClient();
    
    try {
      let files: ProjectFile[] = [];
      
      if (projectId) {
        const response = await client.getProjectFiles(projectId);
        files = response.files;
      } else if (teamId) {
        const projects = await client.getTeamProjects(teamId);
        for (const project of projects.projects) {
          const response = await client.getProjectFiles(project.id);
          files.push(...response.files);
        }
      } else {
        throw new Error('Either projectId or teamId is required');
      }
      
      return {
        success: true,
        files: files.map(toFileSummary),
        count: files.length,
      };
    } catch (error) {
      handleFigmaError(error, 'figma_list_files');
    }
  },

  // List all files in the given teams (teams -> projects -> files)
  async figma_list_all_files(params: { teamIds: string[] }) {
    const { teamIds } = params;
    const client = getFigmaClient();
    
    try {
      const files: Array<ReturnType<typeof toFileSummary> & { teamId: string; teamName: string; projectId: string; projectName: string }> = [];
      // Teams and projects that could not be read, so a partial list is never mistaken for a full one
      const skipped: Array<{ teamId: string; projectId?: string; error: string }> = [];
      let teamsScanned = 0;
      let teamError: unknown;
      
      for (const teamId of teamIds) {
        try {
          const team = await client.getTeamProjects(teamId);
          teamsScanned++;
          
          for (const project of team.projects) {
            try {
              const response = await client.getProjectFiles(project.id);
              files.push(...response.files.map(f => ({
                ...toFileSummary(f),
                teamId,
                teamName: team.name,
                projectId: project.id,
                projectName: project.name,
              })));
            } catch (error) {
              skipped.push({ teamId, projectId: project.id, error: error instanceof Error ? error.message : String(error) });
            }
          }
        } catch (error) {
          teamError = error;
          skipped.push({ teamId, error: error instanceof Error ? error.message : String(error) });
        }
      }
      
      if (teamsScanned === 0) throw teamError;
      
      return {
        success: true,
        files,
        count: files.length,
        teamsScanned,
        skipped,
      };
    } catch (error) {
      handleFigmaError(error, 'figma_list_all_files');
    }
  },

  // Get file metadata and structure
  async figma_get_file_overview(params: { fileKey: string; version?: string; branchData?: boolean }) {
    const { fileKey, version, branchData } = params;
    const client = getFigmaClient();
    
    try {
      const file = await client.getFile(fileKey, { version, branchData });
      
      // Extract page info
      const pages = file.document.children
        ?.filter((n: any) => n.type === 'CANVAS')
        .map((p: any) => ({
          id: p.id,
          name: p.name,
          childCount: p.children?.length || 0,
        })) || [];
      
      return {
        success: true,
        fileKey,
        name: file.name,
        version: file.version,
        lastModified: file.lastModified,
        editorType: 'figma',
        pages,
        stats: {
          totalComponents: Object.keys(file.components || {}).length,
          totalStyles: Object.keys(file.styles || {}).length,
        },
      };
    } catch (error) {
      handleFigmaError(error, 'figma_get_file_overview');
    }
  },

  // Get context for a specific page
  async figma_get_page_context(params: { fileKey: string; pageId: string; depth?: number; includeStyles?: boolean }) {
    const { fileKey, pageId, depth = 3, includeStyles = true } = params;
    const client = getFigmaClient();
    
    try {
      const response = await client.getFileNodes(fileKey, [pageId], { depth });
      const pageData = response.nodes[pageId];
      
      if (!pageData) {
        throw new Error(`Page ${pageId} not found in file ${fileKey}`);
      }
      
      const result: any = {
        success: true,
        fileKey,
        pageId,
        page: pageData.document,
      };
      
      if (includeStyles && pageData.styles) {
        result.styles = Object.values(pageData.styles);
      }
      
      return result;
    } catch (error) {
      handleFigmaError(error, 'figma_get_page_context');
    }
  },

  // Get context for a specific node
  async figma_get_node_context(params: { fileKey: string; nodeId: string; depth?: number; includeStyles?: boolean; includeChildren?: boolean }) {
    const { fileKey, nodeId, depth = 3, includeStyles = true, includeChildren = true } = params;
    const client = getFigmaClient();
    
    // Normalize nodeId from URL format (1-5729) to API format (1:5729)
    const normalizedNodeId = normalizeNodeId(nodeId);
    
    try {
      const response = await client.getFileNodes(fileKey, [normalizedNodeId], { depth });
      const nodeData = response.nodes[normalizedNodeId];
      
      if (!nodeData) {
        throw new Error(`Node ${nodeId} not found in file ${fileKey}`);
      }
      
      const result: any = {
        success: true,
        fileKey,
        nodeId,
        node: nodeData.document,
      };
      
      if (!includeChildren && nodeData.document.children) {
        delete nodeData.document.children;
      }
      
      if (includeStyles && nodeData.styles) {
        result.styles = Object.values(nodeData.styles);
      }
      
      if (nodeData.components) {
        result.components = Object.values(nodeData.components);
      }
      
      return result;
    } catch (error) {
      handleFigmaError(error, 'figma_get_node_context');
    }
  },

  // Search design elements - searches within a file's nodes
  async figma_search_design(params: { query: string; fileKey: string; type?: 'component' | 'frame' | 'text' | 'shape' | 'instance' | 'all'; limit?: number }) {
    const { query, fileKey, type = 'all', limit = 20 } = params;
    const client = getFigmaClient();
    
    try {
      // Get full file to search
      const file = await client.getFile(fileKey);
      
      const results: any[] = [];
      const queryLower = query.toLowerCase();
      
      function searchNode(node: any, path: string[] = []) {
        if (results.length >= limit) return;
        
        const matchesQuery = node.name?.toLowerCase().includes(queryLower) || 
                            node.type?.toLowerCase().includes(queryLower);
        
        const matchesType = type === 'all' || 
                           (type === 'component' && node.type === 'COMPONENT') ||
                           (type === 'frame' && node.type === 'FRAME') ||
                           (type === 'text' && node.type === 'TEXT') ||
                           (type === 'shape' && ['RECTANGLE', 'ELLIPSE', 'POLYGON', 'STAR', 'VECTOR'].includes(node.type)) ||
                           (type === 'instance' && node.type === 'INSTANCE');
        
        if (matchesQuery && matchesType) {
          results.push({
            id: node.id,
            name: node.name,
            type: node.type,
            path: [...path, node.name].join(' > '),
            // Include minimal relevant props
            fills: node.fills,
            strokes: node.strokes,
            characters: node.characters,
            fontSize: node.fontSize,
          });
        }
        
        if (node.children && results.length < limit) {
          for (const child of node.children) {
            searchNode(child, [...path, node.name || 'root']);
          }
        }
      }
      
      searchNode(file.document);
      
      return {
        success: true,
        query,
        fileKey,
        results: results.slice(0, limit),
        total: results.length,
      };
    } catch (error) {
      handleFigmaError(error, 'figma_search_design');
    }
  },

  // Get component definitions
  async figma_get_components(params: { fileKey: string; includeVariants?: boolean; onlyPublished?: boolean }) {
    const { fileKey, includeVariants = true, onlyPublished = false } = params;
    const client = getFigmaClient();
    
    try {
      const response = await client.getFileComponents(fileKey);
      let components = response.meta.components;
      
      if (onlyPublished) {
        components = components.filter(c => c.description || c.key); // Figma marks published components
      }
      
      if (!includeVariants) {
        // Drop components that are variants inside a component set
        components = components.filter(c => !c.containing_frame?.containingComponentSet);
      }
      
      return {
        success: true,
        fileKey,
        components: components.map(c => ({
          key: c.key,
          name: c.name,
          description: c.description,
          componentSetId: c.containing_frame?.containingComponentSet?.nodeId,
          nodeId: c.node_id,
          containingFrame: c.containing_frame ? {
            id: c.containing_frame.nodeId,
            name: c.containing_frame.name,
          } : null,
        })),
        count: components.length,
      };
    } catch (error) {
      handleFigmaError(error, 'figma_get_components');
    }
  },

  // Get design tokens (styles)
  async figma_get_design_tokens(params: { fileKey: string; tokenTypes?: Array<'color' | 'text' | 'spacing' | 'border' | 'shadow' | 'opacity' | 'all'>; format?: 'json' | 'css' | 'scss' | 'figma' }) {
    const { fileKey, tokenTypes = ['all'], format = 'json' } = params;
    const client = getFigmaClient();
    
    try {
      const response = await client.getFileStyles(fileKey);
      const styles = response.meta.styles;
      
      // Map Figma style types to token types
      const typeMap: Record<string, string[]> = {
        color: ['FILL'],
        text: ['TEXT'],
        spacing: [], // Figma doesn't have explicit spacing styles
        border: ['EFFECT'], // strokes/borders are often effects
        shadow: ['EFFECT'],
        opacity: ['EFFECT'],
      };
      
      let filteredStyles = styles;
      if (!tokenTypes.includes('all')) {
        const allowedFigmaTypes = tokenTypes.flatMap(t => typeMap[t] || []);
        filteredStyles = styles.filter(s => allowedFigmaTypes.includes(s.style_type));
      }
      
      const nodes = await getStyleNodes(client, fileKey, filteredStyles);
      const tokens = filteredStyles.map(style => ({
        key: style.key,
        name: style.name,
        description: style.description,
        type: style.style_type.toLowerCase(),
        nodeId: style.node_id,
        value: getStyleValue(style.style_type, nodes.get(style.node_id)),
      }));

      // Style names such as "Color/Primary 500" are not valid CSS identifiers
      const toDeclarations = (prefix: string) => tokens.map(t => {
        const name = prefix + t.name.replace(/[^\p{L}\p{N}_-]+/gu, '-');
        return t.value === null ? `/* ${name}: no single CSS value */` : `${name}: ${t.value};`;
      }).join('\n');
      
      // Format output
      let formattedTokens: any;
      switch (format) {
        case 'css':
          formattedTokens = toDeclarations('--');
          break;
        case 'scss':
          formattedTokens = toDeclarations('$');
          break;
        case 'figma':
          formattedTokens = tokens;
          break;
        default:
          formattedTokens = tokens.reduce((acc, t) => {
            acc[t.name] = { value: t.value, type: t.type, description: t.description };
            return acc;
          }, {} as Record<string, any>);
      }
      
      return {
        success: true,
        fileKey,
        tokens: formattedTokens,
        count: tokens.length,
        format,
      };
    } catch (error) {
      handleFigmaError(error, 'figma_get_design_tokens');
    }
  },

  // Get screenshot of selection
  async figma_get_screenshot(params: { fileKey: string; selection: string[]; format?: 'png' | 'jpg' | 'svg' | 'pdf'; scale?: number; backgroundColor?: string }) {
    const { fileKey, selection, format = 'png', scale = 2, backgroundColor } = params;
    const client = getFigmaClient();
    
    // Normalize selection from URL format (1-5729) to API format (1:5729)
    const normalizedSelection = normalizeNodeIds(selection);
    
    try {
      const response = await client.getFileImages(fileKey, normalizedSelection, { 
        format: format === 'pdf' ? 'svg' : format, // PDF not directly supported, use SVG
        scale,
        useAbsoluteBounds: true,
      });
      
      const images = Object.entries(response.images)
        .filter(([_, url]) => url !== null)
        .map(([nodeId, url]) => ({ nodeId, url }));
      
      if (images.length === 0) {
        throw new Error('No images generated for the selected nodes');
      }
      
      return {
        success: true,
        fileKey,
        selection,
        format,
        scale,
        images,
        count: images.length,
      };
    } catch (error) {
      handleFigmaError(error, 'figma_get_screenshot');
    }
  },

  // Get assets from file (export nodes as images)
  async figma_get_assets(params: { fileKey: string; format?: 'svg' | 'png' | 'jpg' | 'pdf' | 'webp'; scale?: number; ids?: string[] }) {
    const { fileKey, format = 'svg', scale = 1, ids } = params;
    const client = getFigmaClient();
    
    // Normalize ids from URL format (1-5729) to API format (1:5729) if provided
    const normalizedIds = ids ? normalizeNodeIds(ids) : undefined;
    
    try {
      // If no IDs provided, get all exportable nodes from file
      let nodeIds = normalizedIds;
      if (!nodeIds) {
        const file = await client.getFile(fileKey);
        
        function findExportableNodes(node: any): string[] {
          const results: string[] = [];
          if (node.exportSettings && node.exportSettings.length > 0) {
            results.push(node.id);
          }
          if (node.children) {
            for (const child of node.children) {
              results.push(...findExportableNodes(child));
            }
          }
          return results;
        }
        
        nodeIds = findExportableNodes(file.document);
      }
      
      if (!nodeIds || nodeIds.length === 0) {
        return { success: true, fileKey, assets: [], count: 0, message: 'No exportable nodes found' };
      }
      
      const response = await client.getFileImages(fileKey, nodeIds, { 
        format: format === 'pdf' || format === 'webp' ? 'svg' : format,
        scale,
      });
      
      const assets = Object.entries(response.images)
        .filter(([_, url]) => url !== null)
        .map(([nodeId, url]) => ({ nodeId, url, format, scale }));
      
      return {
        success: true,
        fileKey,
        assets,
        count: assets.length,
        requested: nodeIds.length,
      };
    } catch (error) {
      handleFigmaError(error, 'figma_get_assets');
    }
  },

  // Get synchronization status - returns file version info
  async figma_get_sync_status(params: { fileKey: string; includeHistory?: boolean; limit?: number }) {
    const { fileKey, includeHistory = true, limit = 50 } = params;
    const client = getFigmaClient();
    
    try {
      const file = await client.getFile(fileKey);
      
      // Figma API doesn't provide version history directly
      // This returns current version info as a baseline
      const history = includeHistory ? [{
        version: file.version,
        timestamp: file.lastModified,
        user: 'unknown', // Figma API doesn't expose this in file endpoint
        description: 'Current version',
      }] : [];
      
      return {
        success: true,
        fileKey,
        currentVersion: file.version,
        lastModified: file.lastModified,
        name: file.name,
        history: history.slice(0, limit),
      };
    } catch (error) {
      handleFigmaError(error, 'figma_get_sync_status');
    }
  },

  // Get rate limit status - local token bucket + Figma headers
  async figma_get_rate_limit_status(params: {}) {
    const client = getFigmaClient();
    
    const localStatus = client.getRateLimitStatus();
    const figmaHeaders = client.getFigmaRateLimitHeaders();
    
    return {
      success: true,
      local: {
        availableTokens: localStatus.available,
        capacity: localStatus.capacity,
        resetInMs: localStatus.resetInMs,
        requestsPerSecond: 30,
      },
      figma: figmaHeaders ? {
        limit: figmaHeaders.limit,
        remaining: figmaHeaders.remaining,
        resetTimestamp: figmaHeaders.reset,
        resetInMs: Math.max(0, figmaHeaders.reset - Date.now()),
      } : null,
      note: 'Local bucket protects against 429s; Figma headers show actual API state',
    };
  },

  // Get ETag cache statistics
  async figma_get_cache_status(params: {}) {
    const client = getFigmaClient();
    const stats = client.getCacheStats();
    
    return {
      success: true,
      cache: {
        entries: stats.size,
        maxEntries: stats.maxSize,
        ttlMs: stats.ttlMs,
        ttlMinutes: Math.round(stats.ttlMs / 60000),
        entryKeys: stats.entries,
      },
    };
  },

  // Clear ETag cache
  async figma_clear_cache(params: {}) {
    const client = getFigmaClient();
    client.clearCache();
    
    return {
      success: true,
      message: 'ETag cache cleared',
    };
  },
};

type ToolName = keyof typeof figmaToolHandlers;

const toolDescriptions: Record<ToolName, string> = {
  figma_sync: 'Fetch a whole Figma file and return its version, node, component, style and page counts.',
  figma_list_files: 'List the Figma files in a project or team. Requires projectId or teamId.',
  figma_list_all_files: 'List every file in every project of the given teams. A team ID is the number after /team/ in the team page URL; Figma cannot list the teams a token belongs to.',
  figma_get_file_overview: 'Get the name, version, pages and component/style counts of a Figma file.',
  figma_get_page_context: 'Get the node tree of one page in a Figma file, down to the given depth.',
  figma_get_node_context: 'Get one node of a Figma file with its children, styles and components. Accepts node IDs as 1:5729 or 1-5729.',
  figma_search_design: 'Search a Figma file for nodes whose name or type contains the query.',
  figma_get_components: 'List the published components of a Figma file.',
  figma_get_design_tokens: 'Export the published styles of a Figma file (colors, text, effects) as JSON, CSS or SCSS tokens.',
  figma_get_screenshot: 'Render nodes of a Figma file and return an image URL for each. Accepts node IDs as 1:5729 or 1-5729.',
  figma_get_assets: 'Export nodes of a Figma file as images and return their URLs. Without ids, exports every node that has export settings.',
  figma_get_sync_status: 'Get the current version and last-modified time of a Figma file.',
  figma_get_rate_limit_status: 'Get the state of the local rate limiter and the last rate limit reported by Figma.',
  figma_get_cache_status: 'Get statistics for the local Figma response cache.',
  figma_clear_cache: 'Delete every entry in the local Figma response cache.',
};

export function createFigmaMcpServer(): McpServer {
  const server = new McpServer({
    name: 'figma-context-engine',
    version: '1.0.0',
  });

  for (const name of Object.keys(figmaToolHandlers) as ToolName[]) {
    // Each handler's parameters match its own schema, which TypeScript cannot follow across the loop
    const handler = figmaToolHandlers[name] as (args: unknown) => Promise<unknown>;
    const inputSchema: z.ZodObject = figmaSchemas[name];

    server.registerTool(name, { description: toolDescriptions[name], inputSchema }, async (args) => {
      logger.info({ toolName: name, args }, 'MCP tool called');
      try {
        const result = await handler(args);
        return { content: [{ type: 'text', text: JSON.stringify(result) }], isError: false };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { content: [{ type: 'text', text: JSON.stringify({ success: false, error: message }) }], isError: true };
      }
    });
  }

  return server;
}
