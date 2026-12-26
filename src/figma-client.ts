/**
 * Figma REST API Client
 * 
 * Uses native fetch (Node 18+) with proper error handling,
 * rate limit awareness, and request/response typing.
 */

import { z } from 'zod';
import pino from 'pino';
import { PersistentETagCache, getPersistentCache } from './persistent-cache.js';

// Module-level logger for Figma client
const figmaLogger = pino({
  name: 'figma-client',
  level: process.env.FIGMA_LOG_LEVEL || 'info',
  transport: process.env.NODE_ENV !== 'production' ? {
    target: 'pino-pretty',
    options: { colorize: true, translateTime: 'HH:MM:ss Z', ignore: 'pid,hostname' },
  } : undefined,
});

// ============================================================================
// Rate Limiter: Token Bucket Algorithm
// ============================================================================

/**
 * Token Bucket rate limiter for Figma API (30 req/s limit)
 * Thread-safe for single-threaded Node.js event loop
 */
export class TokenBucket {
  private tokens: number;
  private lastRefill: number;
  private readonly refillRate: number; // tokens per millisecond
  private readonly capacity: number;
  private readonly waitQueue: Array<{ resolve: () => void; tokens: number }> = [];

  constructor(
    public readonly requestsPerSecond: number = 30,
    public readonly burstCapacity?: number
  ) {
    this.capacity = burstCapacity ?? requestsPerSecond;
    this.tokens = this.capacity;
    this.lastRefill = Date.now();
    this.refillRate = requestsPerSecond / 1000; // tokens per ms
  }

  private refill(): void {
    const now = Date.now();
    const elapsed = now - this.lastRefill;
    const newTokens = elapsed * this.refillRate;
    this.tokens = Math.min(this.capacity, this.tokens + newTokens);
    this.lastRefill = now;
  }

  /**
   * Try to consume tokens without blocking
   * @returns true if tokens were available
   */
  tryConsume(tokens: number = 1): boolean {
    this.refill();
    if (this.tokens >= tokens) {
      this.tokens -= tokens;
      return true;
    }
    return false;
  }

  /**
   * Consume tokens, blocking until available
   * @param tokens - Number of tokens to consume
   * @returns Promise that resolves when tokens are available
   */
  async consume(tokens: number = 1): Promise<void> {
    this.refill();
    if (this.tokens >= tokens) {
      this.tokens -= tokens;
      return;
    }

    // Calculate wait time
    const deficit = tokens - this.tokens;
    const waitMs = Math.ceil(deficit / this.refillRate);

    return new Promise((resolve) => {
      this.waitQueue.push({ resolve, tokens });
      setTimeout(() => {
        const idx = this.waitQueue.findIndex(w => w.resolve === resolve);
        if (idx !== -1) {
          this.waitQueue.splice(idx, 1);
          this.consume(tokens).then(resolve);
        }
      }, waitMs);
    });
  }

  /**
   * Get current available tokens (refills first)
   */
  getAvailableTokens(): number {
    this.refill();
    return this.tokens;
  }

  /**
   * Get time until next token available (ms)
   */
  getTimeUntilReady(tokens: number = 1): number {
    this.refill();
    if (this.tokens >= tokens) return 0;
    return Math.ceil((tokens - this.tokens) / this.refillRate);
  }

  /**
   * Reset bucket to full capacity
   */
  reset(): void {
    this.tokens = this.capacity;
    this.lastRefill = Date.now();
  }
}

// ============================================================================
// Types & Schemas
// ============================================================================

const FIGMA_API_BASE = 'https://api.figma.com/v1';

export const FigmaErrorSchema = z.object({
  status: z.number(),
  err: z.string(),
});

export type FigmaError = z.infer<typeof FigmaErrorSchema>;

export interface FigmaClientOptions {
  accessToken: string;
  baseUrl?: string;
  timeout?: number;
}

export interface FileResponse {
  name: string;
  lastModified: string;
  version: string;
  document: FigmaNode;
  components: Record<string, FigmaComponent>;
  styles: Record<string, FigmaStyle>;
  schemaVersion: number;
}

export interface FigmaNode {
  id: string;
  name: string;
  type: string;
  children?: FigmaNode[];
  [key: string]: unknown;
}

export interface FigmaComponent {
  key: string;
  name: string;
  description: string;
  componentSetId?: string;
  nodeId: string;
  containingFrame?: FigmaNode;
}

export interface FigmaStyle {
  key: string;
  name: string;
  description: string;
  styleType: 'FILL' | 'TEXT' | 'EFFECT' | 'GRID';
  nodeId: string;
}

export interface FileNodesResponse {
  nodes: Record<string, { document: FigmaNode; components: Record<string, FigmaComponent>; styles: Record<string, FigmaStyle> } | null>;
}

export interface FileImagesResponse {
  images: Record<string, string | null>;
  err?: string;
}

// Unlike the maps inside a file response, the published component and style
// endpoints return arrays whose items use snake_case field names.
export interface PublishedComponent {
  key: string;
  file_key: string;
  node_id: string;
  name: string;
  description: string;
  containing_frame?: {
    nodeId?: string;
    name?: string;
    containingComponentSet?: { nodeId?: string; name?: string } | null;
  };
}

export interface PublishedStyle {
  key: string;
  file_key: string;
  node_id: string;
  name: string;
  description: string;
  style_type: 'FILL' | 'TEXT' | 'EFFECT' | 'GRID';
}

export interface ComponentsResponse {
  meta: {
    components: PublishedComponent[];
  };
}

export interface StylesResponse {
  meta: {
    styles: PublishedStyle[];
  };
}

export interface ProjectFile {
  key: string;
  name: string;
  last_modified: string;
  thumbnail_url?: string;
}

export interface ProjectsFilesResponse {
  name: string;
  files: ProjectFile[];
}

export interface TeamsProjectsResponse {
  name: string;
  projects: Array<{
    id: string;
    name: string;
  }>;
};
// ============================================================================
// Figma Client Class
// ============================================================================

interface CacheEntry<T> {
  data: T;
  etag: string;
  timestamp: number;
  endpoint: string;
}

export class FigmaClient {
  private accessToken: string;
  private baseUrl: string;
  private timeout: number;
  private rateLimiter: TokenBucket;
  private readonly maxRetries = 3;
  private readonly baseRetryDelay = 1000; // 1 second
  
  // ETag cache for conditional requests (persistent)
  private etagCache: PersistentETagCache;
  
  // Last response rate limit headers from Figma
  private lastRateLimitHeaders: {
    limit: number;
    remaining: number;
    reset: number;
  } | null = null;

  constructor(options: FigmaClientOptions) {
    this.accessToken = options.accessToken;
    this.baseUrl = options.baseUrl || FIGMA_API_BASE;
    this.timeout = options.timeout || 30000;
    // Figma API limit: 30 requests/second with burst of 30
    this.rateLimiter = new TokenBucket(30, 30);
    // ETag cache: 5 min TTL, max 100 entries (persistent)
    this.etagCache = getPersistentCache({ defaultTtlMs: 5 * 60 * 1000, maxSize: 100 });
  }

  /**
   * Get current rate limiter status
   */
  getRateLimitStatus(): { available: number; capacity: number; resetInMs: number } {
    return {
      available: Math.floor(this.rateLimiter.getAvailableTokens()),
      capacity: this.rateLimiter['capacity'],
      resetInMs: this.rateLimiter.getTimeUntilReady(1),
    };
  }

  /**
   * Get last Figma API rate limit headers
   */
  getFigmaRateLimitHeaders(): { limit: number; remaining: number; reset: number } | null {
    return this.lastRateLimitHeaders;
  }

  /**
   * Get ETag cache statistics
   */
  getCacheStats(): { size: number; maxSize: number; ttlMs: number; entries: string[] } {
    return this.etagCache.getStats();
  }

  /**
   * Clear ETag cache
   */
  clearCache(): void {
    this.etagCache.clear();
  }

  /**
   * Invalidate cache for a specific endpoint
   */
  invalidateCache(endpoint: string, init?: RequestInit): boolean {
    return this.etagCache.delete(endpoint, init);
  }

  private async request<T>(endpoint: string, init?: RequestInit): Promise<T> {
    // Wait for rate limiter token
    await this.rateLimiter.consume(1);

    const url = `${this.baseUrl}${endpoint}`;
    const method = init?.method || 'GET';
    const isGetRequest = method === 'GET';
    let attempt = 0;

    // Check ETag cache for GET requests
    let cachedEntry: { data: T; etag: string } | null = null;
    if (isGetRequest) {
      cachedEntry = this.etagCache.get<T>(endpoint, init);
    }

    while (true) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), this.timeout);

      try {
        // Build headers with conditional request support
        figmaLogger.debug({ 
          tokenPrefix: this.accessToken.substring(0, 10) + '...',
          url: this.baseUrl + endpoint
        }, 'Using Figma token for request');
        const headers = new Headers();
        headers.set('X-Figma-Token', this.accessToken);
        headers.set('Content-Type', 'application/json');
        
        // Merge any custom headers from init
        if (init?.headers) {
          const customHeaders = new Headers(init.headers);
          customHeaders.forEach((value, key) => {
            headers.set(key, value);
          });
        }

        // Add If-None-Match for conditional GET requests
        if (isGetRequest && cachedEntry) {
          headers.set('If-None-Match', cachedEntry.etag);
        }

        const response = await fetch(url, {
          ...init,
          headers,
          signal: controller.signal,
        });

        clearTimeout(timeoutId);

        figmaLogger.debug({ status: response.status, endpoint }, 'Figma API response');

        // Handle 304 Not Modified - return cached data
        if (response.status === 304) {
          figmaLogger.debug({ endpoint }, 'Figma API cache hit (304)');
          const cachedData = this.etagCache.getCached<T>(endpoint, init);
          if (cachedData) {
            return cachedData;
          }
          // Cache miss after 304 (shouldn't happen), fall through to refetch
        }

        // Handle rate limit response (429)
        if (response.status === 429) {
          // Handle rate limit response (429) - NO RETRIES (wait times are impractical)
          const retryAfter = response.headers.get('Retry-After');
          const resetHeader = response.headers.get('X-RateLimit-Reset');
          
          let waitMs = 0;
          
          if (retryAfter) {
            waitMs = parseInt(retryAfter, 10) * 1000;
          } else if (resetHeader) {
            const resetTime = parseInt(resetHeader, 10) * 1000;
            waitMs = Math.max(0, resetTime - Date.now());
          }
          
          figmaLogger.warn({ 
            waitMs, 
            retryAfter: retryAfter ? `${retryAfter}s` : 'N/A',
            resetHeader: resetHeader ? new Date(parseInt(resetHeader) * 1000).toISOString() : 'N/A',
            endpoint 
          }, 'Figma API rate limited - failing fast (no retries)');
          
          // Throw immediately - no retries for rate limits (wait times too long)
          const waitStr = waitMs > 0 ? ` (retry after ~${Math.ceil(waitMs/60000)} min)` : '';
          throw new FigmaApiError(429, `Rate limit exceeded${waitStr}. Try again later.`, endpoint);
        }

        if (!response.ok) {
          const errorText = await response.text();
          let errorMessage: string;
          try {
            const errorJson = JSON.parse(errorText);
            errorMessage = errorJson.err || errorText;
          } catch {
            errorMessage = errorText;
          }
          throw new FigmaApiError(response.status, errorMessage, endpoint);
        }

        // Capture Figma rate limit headers
        const limit = response.headers.get('X-RateLimit-Limit');
        const remaining = response.headers.get('X-RateLimit-Remaining');
        const reset = response.headers.get('X-RateLimit-Reset');
        
        if (limit && remaining && reset) {
          this.lastRateLimitHeaders = {
            limit: parseInt(limit, 10),
            remaining: parseInt(remaining, 10),
            reset: parseInt(reset, 10) * 1000, // Convert to ms
          };
        }

        // Capture and store ETag for GET requests
        if (isGetRequest) {
          const etag = response.headers.get('ETag');
          if (etag) {
            const data = await response.json() as T;
            this.etagCache.set(endpoint, data, etag, init);
            return data;
          }
        }

        return await response.json() as T;
      } catch (error) {
        clearTimeout(timeoutId);
        if (error instanceof FigmaApiError) throw error;
        if (error instanceof DOMException && error.name === 'AbortError') {
          throw new FigmaApiError(408, 'Request timeout', endpoint);
        }
        // Network errors - retry with backoff
        if (attempt < this.maxRetries) {
          const waitMs = this.baseRetryDelay * Math.pow(2, attempt);
          figmaLogger.warn({ attempt: attempt + 1, maxRetries: this.maxRetries, waitMs, endpoint, error: String(error) }, 'Figma API network error, retrying');
          await new Promise(r => setTimeout(r, waitMs));
          attempt++;
          continue;
        }
        throw new FigmaApiError(0, `Network error: ${error instanceof Error ? error.message : String(error)}`, endpoint);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // File Operations
  // ---------------------------------------------------------------------------

  async getFile(fileKey: string, options?: { version?: string; branchData?: boolean; geometry?: 'paths' }): Promise<FileResponse> {
    const params = new URLSearchParams();
    if (options?.version) params.set('version', options.version);
    if (options?.branchData) params.set('branch_data', 'true');
    if (options?.geometry) params.set('geometry', options.geometry);
    
    const query = params.toString() ? `?${params.toString()}` : '';
    return this.request<FileResponse>(`/files/${fileKey}${query}`);
  }

  async getFileNodes(fileKey: string, nodeIds: string[], options?: { depth?: number; geometry?: 'paths' }): Promise<FileNodesResponse> {
    const params = new URLSearchParams();
    params.set('ids', nodeIds.join(','));
    if (options?.depth) params.set('depth', String(options.depth));
    if (options?.geometry) params.set('geometry', options.geometry);
    
    return this.request<FileNodesResponse>(`/files/${fileKey}/nodes?${params.toString()}`);
  }

  async getFileImages(
    fileKey: string, 
    nodeIds: string[], 
    options?: { format?: 'png' | 'jpg' | 'svg' | 'pdf'; scale?: number; useAbsoluteBounds?: boolean }
  ): Promise<FileImagesResponse> {
    const params = new URLSearchParams();
    params.set('ids', nodeIds.join(','));
    if (options?.format) params.set('format', options.format);
    if (options?.scale) params.set('scale', String(options.scale));
    if (options?.useAbsoluteBounds) params.set('use_absolute_bounds', 'true');
    
    // Renders nodes. /files/:key/images is a different endpoint that lists image fills.
    return this.request<FileImagesResponse>(`/images/${fileKey}?${params.toString()}`);
  }

  // ---------------------------------------------------------------------------
  // Component Operations
  // ---------------------------------------------------------------------------

  async getFileComponents(fileKey: string): Promise<ComponentsResponse> {
    return this.request<ComponentsResponse>(`/files/${fileKey}/components`);
  }

  async getComponent(componentKey: string): Promise<{ component: FigmaComponent }> {
    return this.request<{ component: FigmaComponent }>(`/components/${componentKey}`);
  }

  // ---------------------------------------------------------------------------
  // Style/Design Token Operations
  // ---------------------------------------------------------------------------

  async getFileStyles(fileKey: string): Promise<StylesResponse> {
    return this.request<StylesResponse>(`/files/${fileKey}/styles`);
  }

  async getStyle(styleKey: string): Promise<{ style: FigmaStyle }> {
    return this.request<{ style: FigmaStyle }>(`/styles/${styleKey}`);
  }

  // ---------------------------------------------------------------------------
  // Project & Team Operations
  // ---------------------------------------------------------------------------

  async getProjectFiles(projectId: string): Promise<ProjectsFilesResponse> {
    return this.request<ProjectsFilesResponse>(`/projects/${projectId}/files`);
  }

  async getTeamProjects(teamId: string): Promise<TeamsProjectsResponse> {
    return this.request<TeamsProjectsResponse>(`/teams/${teamId}/projects`);
  }

  // ---------------------------------------------------------------------------
  // Utility
  // ---------------------------------------------------------------------------

  async validateToken(): Promise<boolean> {
    try {
      await this.request<{ id: string }>('/me');
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Get the user the token belongs to, for debugging permissions.
   * Figma has no endpoint that lists a user's teams.
   */
  async getTokenInfo(): Promise<{
    user?: { id: string; handle: string; email: string };
    error?: string;
  }> {
    try {
      const user = await this.request<{ id: string; handle: string; email: string }>('/me');
      return { user };
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
  }
}

// ============================================================================
// Error Class
// ============================================================================

export class FigmaApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly endpoint?: string
  ) {
    super(message);
    this.name = 'FigmaApiError';
  }

  isNotFound(): boolean {
    return this.status === 404;
  }

  isUnauthorized(): boolean {
    return this.status === 401 || this.status === 403;
  }

  isRateLimited(): boolean {
    return this.status === 429;
  }

  isTimeout(): boolean {
    return this.status === 408;
  }
}

// ============================================================================
// Singleton Factory
// ============================================================================

let figmaClientInstance: FigmaClient | null = null;

export function createFigmaClient(accessToken?: string): FigmaClient {
  const token = accessToken || process.env.FIGMA_ACCESS_TOKEN;
  
  if (!token) {
    throw new Error('FIGMA_ACCESS_TOKEN environment variable is required');
  }
  
  figmaClientInstance = new FigmaClient({ accessToken: token });
  return figmaClientInstance;
}

export function getFigmaClient(): FigmaClient {
  if (!figmaClientInstance) {
    return createFigmaClient();
  }
  return figmaClientInstance;
}