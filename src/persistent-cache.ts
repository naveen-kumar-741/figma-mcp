import Database from 'better-sqlite3';
import { join } from 'path';
import { mkdirSync, existsSync } from 'fs';
import { homedir } from 'os';

export interface CacheEntry<T> {
  data: T;
  etag: string;
  timestamp: number;
  endpoint: string;
}

export interface CacheStats {
  size: number;
  maxSize: number;
  ttlMs: number;
  entries: string[];
  dbPath: string;
}

/**
 * Persistent ETag Cache using SQLite
 * Survives server restarts, stores ETag and response data
 */
export class PersistentETagCache {
  private db: Database.Database;
  private readonly defaultTtl: number;
  private readonly maxSize: number;
  private readonly dbPath: string;

  constructor(options: { 
    defaultTtlMs?: number; 
    maxSize?: number; 
    dbPath?: string;
    dbName?: string;
  } = {}) {
    this.defaultTtl = options.defaultTtlMs ?? 5 * 60 * 1000; // 5 minutes
    this.maxSize = options.maxSize ?? 100;
    
    // Determine database path
    if (options.dbPath) {
      this.dbPath = options.dbPath;
    } else if (options.dbName) {
      const cacheDir = join(homedir(), '.figma-mcp', 'cache');
      mkdirSync(cacheDir, { recursive: true });
      this.dbPath = join(cacheDir, `${options.dbName}.sqlite`);
    } else {
      const cacheDir = join(homedir(), '.figma-mcp', 'cache');
      mkdirSync(cacheDir, { recursive: true });
      this.dbPath = join(cacheDir, 'etag-cache.sqlite');
    }

    // Initialize database
    this.db = new Database(this.dbPath);
    this.initSchema();
    
    // Enable WAL mode for better concurrent access
    this.db.pragma('journal_mode = WAL');
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS cache_entries (
        key TEXT PRIMARY KEY,
        endpoint TEXT NOT NULL,
        data TEXT NOT NULL,
        etag TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        ttl_ms INTEGER NOT NULL
      );
      
      CREATE INDEX IF NOT EXISTS idx_cache_endpoint ON cache_entries(endpoint);
      CREATE INDEX IF NOT EXISTS idx_cache_timestamp ON cache_entries(timestamp);
    `);
  }

  private makeKey(endpoint: string, init?: RequestInit): string {
    const method = init?.method || 'GET';
    const body = init?.body ? JSON.stringify(init.body) : '';
    return `${method}:${endpoint}:${body}`;
  }

  /**
   * Get cached data with ETag for conditional requests
   */
  get<T>(endpoint: string, init?: RequestInit): { data: T; etag: string } | null {
    const key = this.makeKey(endpoint, init);
    
    const row = this.db.prepare(`
      SELECT data, etag, timestamp, ttl_ms 
      FROM cache_entries 
      WHERE key = ?
    `).get(key) as { data: string; etag: string; timestamp: number; ttl_ms: number } | undefined;

    if (!row) return null;

    // Check TTL
    const age = Date.now() - row.timestamp;
    if (age > row.ttl_ms) {
      this.delete(key);
      return null;
    }

    try {
      return { data: JSON.parse(row.data) as T, etag: row.etag };
    } catch {
      this.delete(key);
      return null;
    }
  }

  /**
   * Get cached data without checking ETag (for 304 responses)
   */
  getCached<T>(endpoint: string, init?: RequestInit): T | null {
    const key = this.makeKey(endpoint, init);
    
    const row = this.db.prepare(`
      SELECT data, timestamp, ttl_ms 
      FROM cache_entries 
      WHERE key = ?
    `).get(this.makeKey(endpoint, init)) as { data: string; timestamp: number; ttl_ms: number } | undefined;

    if (!row) return null;

    // Check TTL
    const age = Date.now() - row.timestamp;
    if (age > row.ttl_ms) {
      this.delete(key);
      return null;
    }

    try {
      return JSON.parse(row.data) as T;
    } catch {
      this.delete(key);
      return null;
    }
  }

  /**
   * Store response data with ETag
   */
  set<T>(endpoint: string, data: T, etag: string, init?: RequestInit): void {
    const key = this.makeKey(endpoint, init);
    const now = Date.now();
    const ttl = this.defaultTtl;

    // Evict oldest if at capacity
    const count = this.db.prepare('SELECT COUNT(*) as count FROM cache_entries').get() as { count: number };
    if (count.count >= this.maxSize) {
      this.db.prepare(`
        DELETE FROM cache_entries 
        WHERE key = (SELECT key FROM cache_entries ORDER BY timestamp ASC LIMIT 1)
      `).run();
    }

    this.db.prepare(`
      INSERT OR REPLACE INTO cache_entries (key, endpoint, data, etag, timestamp, ttl_ms)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(key, endpoint, JSON.stringify(data), etag, now, ttl);
  }

  /**
   * Check if key exists and is not expired
   */
  has(endpoint: string, init?: RequestInit): boolean {
    const key = this.makeKey(endpoint, init);
    const row = this.db.prepare('SELECT timestamp, ttl_ms FROM cache_entries WHERE key = ?').get(key) as { timestamp: number; ttl_ms: number } | undefined;
    
    if (!row) return false;
    
    // Check TTL
    const age = Date.now() - row.timestamp;
    if (age > row.ttl_ms) {
      this.delete(key);
      return false;
    }
    
    return true;
  }

  /**
   * Delete specific cache entry
   */
  delete(endpoint: string, init?: RequestInit): boolean {
    const key = this.makeKey(endpoint, init);
    const result = this.db.prepare('DELETE FROM cache_entries WHERE key = ?').run(key);
    return result.changes > 0;
  }

  /**
   * Clear all cache entries
   */
  clear(): void {
    this.db.prepare('DELETE FROM cache_entries').run();
  }

  /**
   * Get cache statistics
   */
  getStats(): CacheStats {
    const count = this.db.prepare('SELECT COUNT(*) as count FROM cache_entries').get() as { count: number };
    const entries = this.db.prepare('SELECT key FROM cache_entries ORDER BY timestamp DESC').all() as { key: string }[];
    
    return {
      size: count.count,
      maxSize: this.maxSize,
      ttlMs: this.defaultTtl,
      entries: entries.map(e => e.key),
      dbPath: this.dbPath,
    };
  }

  /**
   * Clean up expired entries
   */
  cleanup(): number {
    const now = Date.now();
    const result = this.db.prepare(`
      DELETE FROM cache_entries 
      WHERE timestamp + ttl_ms < ?
    `).run(now);
    return result.changes;
  }

  /**
   * Close database connection
   */
  close(): void {
    this.db.close();
  }
}

// Singleton instance for backward compatibility
let persistentCacheInstance: PersistentETagCache | null = null;

export function getPersistentCache(options?: {
  defaultTtlMs?: number;
  maxSize?: number;
  dbPath?: string;
  dbName?: string;
}): PersistentETagCache {
  if (!persistentCacheInstance) {
    persistentCacheInstance = new PersistentETagCache(options);
  }
  return persistentCacheInstance;
}

export function closePersistentCache(): void {
  if (persistentCacheInstance) {
    persistentCacheInstance.close();
    persistentCacheInstance = null;
  }
}