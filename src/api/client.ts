// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import * as https from 'node:https';
import {
  assertDelegatedRequest,
  type DelegatedTenant,
  isManagedTenantId,
  isNamespaceName,
  NAMESPACE_PATH,
  type NamespaceObject,
  type NamespaceWrite,
  parseNamespaceInventory,
  parseNamespaceObject,
} from '@f5-sales-demo/xcsh-f5-core/contexts';
import { XCSHApiError } from '../utils/errors';
import { getLogger } from '../utils/logger';
import type { AuthProvider } from './auth';
import { API_ENDPOINTS, type ApiBase, type ResourceTypeInfo } from './resourceTypes';

/**
 * Options for list operations
 */
export interface ListOptions {
  /** API base path - 'config' or 'web' */
  apiBase?: ApiBase;
  /** Service segment for extended API paths (e.g., 'dns' for /api/config/dns/namespaces/...) */
  serviceSegment?: string;
  /** Custom list endpoint path (overrides standard path construction) */
  customListPath?: string;
  /** HTTP method for list operation - some APIs use POST instead of GET */
  listMethod?: 'GET' | 'POST';
  /** Whether this is a tenant-level resource (no namespace in path) */
  tenantLevel?: boolean;
  /** Response field containing list items (default: 'items') */
  listResponseField?: string;
  /** Label filter for filtering results */
  labelFilter?: string;
}

/**
 * Build the API path for a resource operation
 * Supports extended API paths with service segments (e.g., /api/config/dns/namespaces/...)
 */
function buildApiPath(
  namespace: string,
  resourceType: string,
  name?: string,
  apiBase: ApiBase = 'config',
  serviceSegment?: string,
): string {
  // Dynamic API base path construction - supports all 23 F5 XC API bases
  const basePath = `/api/${apiBase}`;
  // Insert service segment if present (e.g., /api/config/dns/namespaces/...)
  const baseWithService = serviceSegment ? `${basePath}/${serviceSegment}` : basePath;
  const path = name
    ? `${baseWithService}/namespaces/${namespace}/${resourceType}/${name}`
    : `${baseWithService}/namespaces/${namespace}/${resourceType}`;
  return path;
}

/**
 * HTTP response interface
 */
interface HttpResponse {
  statusCode: number;
  body: string;
  headers: Record<string, string | string[] | undefined>;
}

/**
 * Request options for API calls
 */
export interface RequestOptions {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  body?: unknown;
  queryParams?: Record<string, string | string[]>;
  timeout?: number;
  signal?: AbortSignal;
}

/**
 * List response structure from F5 XC API
 */
interface ListResponse<T> {
  items: T[];
  errors?: Array<{ message: string }>;
}

/**
 * Resource metadata structure
 */
export interface ResourceMetadata {
  name: string;
  namespace: string;
  uid?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  creation_timestamp?: string;
  modification_timestamp?: string;
}

/**
 * Generic resource structure
 */
export interface Resource<TSpec = unknown> {
  metadata: ResourceMetadata;
  spec: TSpec;
  system_metadata?: Record<string, unknown>;
  status?: unknown[];
}

/**
 * Site type enumeration from F5 XC API
 */
type SiteType = 'INVALID' | 'REGIONAL_EDGE' | 'CUSTOMER_EDGE' | 'NGINX_ONE';

/**
 * Geographic coordinates
 */
interface Coordinates {
  latitude?: number;
  longitude?: number;
}

/**
 * Site specification from F5 XC Sites API
 */
interface SiteSpec {
  site_type?: SiteType;
  address?: string;
  region?: string;
  coordinates?: Coordinates;
  connected_re?: { name: string };
  connected_re_for_info?: { name: string };
  volterra_software_version?: string;
  operating_system_version?: string;
  inside_vip?: string;
  outside_vip?: string;
}

/**
 * Site resource from F5 XC Sites API
 */
export interface Site extends Resource<SiteSpec> {
  get_spec?: SiteSpec;
}

/**
 * F5 Distributed Cloud API Client
 */
export class XCSHClient {
  private readonly baseUrl: string;
  private readonly authProvider: AuthProvider;
  private readonly logger = getLogger();
  private readonly defaultTimeout = 30000;

  constructor(
    baseUrl: string,
    authProvider: AuthProvider,
    private readonly scope?: {
      assertCurrent(): void;
      verifyRoute(signal?: AbortSignal): Promise<void>;
      delegatedTenant?: DelegatedTenant;
    },
  ) {
    // Normalize base URL (remove trailing slash)
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.authProvider = authProvider;
  }

  /**
   * Create a new resource
   */
  async create<T extends Resource>(
    namespace: string,
    resourceType: string,
    body: T,
    apiBase: ApiBase = 'config',
    serviceSegment?: string,
  ): Promise<T> {
    this.logger.debug('api.request.started');

    return this.request<T>({
      method: 'POST',
      path: buildApiPath(namespace, resourceType, undefined, apiBase, serviceSegment),
      body,
    });
  }

  /**
   * Get a single resource
   */
  async get<T extends Resource>(
    namespace: string,
    resourceType: string,
    name: string,
    responseFormat?: string,
    apiBase: ApiBase = 'config',
    serviceSegment?: string,
  ): Promise<T> {
    this.logger.debug('api.request.started');

    const queryParams: Record<string, string> = {};
    if (responseFormat) {
      queryParams.response_format = responseFormat;
    }

    return this.request<T>({
      method: 'GET',
      path: buildApiPath(namespace, resourceType, name, apiBase, serviceSegment),
      queryParams: Object.keys(queryParams).length > 0 ? queryParams : undefined,
    });
  }

  /**
   * Get a single resource with advanced options for non-standard APIs
   */
  async getWithOptions<T extends Resource>(
    namespace: string,
    resourceType: string,
    name: string,
    options: {
      apiBase?: ApiBase;
      serviceSegment?: string;
      customGetPath?: string;
      responseFormat?: string;
    } = {},
  ): Promise<T> {
    const { apiBase = 'config', serviceSegment, customGetPath, responseFormat } = options;

    this.logger.debug('api.request.started');

    // Build the path
    let path: string;
    if (customGetPath) {
      // Use custom path with namespace and name substitution
      path = customGetPath.replace('{namespace}', namespace).replace('{name}', name);
    } else {
      path = buildApiPath(namespace, resourceType, name, apiBase, serviceSegment);
    }

    const queryParams: Record<string, string> = {};
    if (responseFormat) {
      queryParams.response_format = responseFormat;
    }

    return this.request<T>({
      method: 'GET',
      path,
      queryParams: Object.keys(queryParams).length > 0 ? queryParams : undefined,
    });
  }

  /**
   * List resources in a namespace
   */
  async list<T extends Resource>(
    namespace: string,
    resourceType: string,
    labelFilter?: string,
    apiBase: ApiBase = 'config',
  ): Promise<T[]> {
    return this.listWithOptions<T>(namespace, resourceType, { apiBase, labelFilter });
  }

  /**
   * List resources with advanced options for non-standard APIs
   */
  async listWithOptions<T extends Resource>(
    namespace: string,
    resourceType: string,
    options: ListOptions = {},
  ): Promise<T[]> {
    const {
      apiBase = 'config',
      serviceSegment,
      customListPath,
      listMethod = 'GET',
      tenantLevel = false,
      listResponseField = 'items',
      labelFilter,
    } = options;

    this.logger.debug('api.request.started');

    // Build the path
    let path: string;
    if (customListPath) {
      // Use custom path with namespace substitution
      path = customListPath.replace('{namespace}', namespace);
    } else if (tenantLevel) {
      // Tenant-level resource - no namespace in path (dynamic API base)
      const basePath = `/api/${apiBase}`;
      path = `${basePath}/${resourceType}`;
    } else {
      // Standard path (with optional service segment for extended APIs like /api/config/dns/...)
      path = buildApiPath(namespace, resourceType, undefined, apiBase, serviceSegment);
    }

    const queryParams: Record<string, string> = {};
    if (labelFilter) {
      queryParams.label_filter = labelFilter;
    }

    const response = await this.request<Record<string, unknown>>({
      method: listMethod,
      path,
      queryParams: Object.keys(queryParams).length > 0 ? queryParams : undefined,
      body: listMethod === 'POST' ? {} : undefined,
    });

    // Extract items from the response using the configured field
    const items = response[listResponseField] as T[] | undefined;
    return items || [];
  }

  /**
   * Create list options from ResourceTypeInfo
   */
  static buildListOptions(resourceType: ResourceTypeInfo, labelFilter?: string): ListOptions {
    return {
      apiBase: resourceType.apiBase,
      serviceSegment: resourceType.serviceSegment,
      customListPath: resourceType.customListPath,
      listMethod: resourceType.listMethod,
      tenantLevel: resourceType.tenantLevel,
      listResponseField: resourceType.listResponseField,
      labelFilter,
    };
  }

  /**
   * Replace (update) a resource
   */
  async replace<T extends Resource>(
    namespace: string,
    resourceType: string,
    name: string,
    body: T,
    apiBase: ApiBase = 'config',
    serviceSegment?: string,
  ): Promise<T> {
    this.logger.debug('api.request.started');

    return this.request<T>({
      method: 'PUT',
      path: buildApiPath(namespace, resourceType, name, apiBase, serviceSegment),
      body,
    });
  }

  /**
   * Delete a resource
   */
  async delete(
    namespace: string,
    resourceType: string,
    name: string,
    failIfReferred = false,
    apiBase: ApiBase = 'config',
    serviceSegment?: string,
  ): Promise<void> {
    this.logger.debug('api.request.started');

    const queryParams: Record<string, string> = {};
    if (failIfReferred) {
      queryParams.fail_if_referred = 'true';
    }

    await this.request<void>({
      method: 'DELETE',
      path: buildApiPath(namespace, resourceType, name, apiBase, serviceSegment),
      queryParams: Object.keys(queryParams).length > 0 ? queryParams : undefined,
    });
  }

  /**
   * List all namespaces
   */
  async listNamespaces(): Promise<Array<{ name: string; metadata: ResourceMetadata }>> {
    this.logger.debug('api.request.started');

    const response = await this.request<ListResponse<{ name: string; metadata: ResourceMetadata }>>({
      method: 'GET',
      path: API_ENDPOINTS.NAMESPACES,
    });

    if (this.scope?.delegatedTenant && !parseNamespaceInventory(response, this.scope.delegatedTenant.tenantId)) {
      throw new Error('The namespace inventory did not match the selected managed tenant.');
    }
    return response.items || [];
  }

  async readNamespaceInventory(signal?: AbortSignal) {
    const body = await this.request<unknown>({ method: 'GET', path: NAMESPACE_PATH, signal });
    const inventory = parseNamespaceInventory(body, this.scope?.delegatedTenant?.tenantId);
    if (!inventory) {
      throw new Error('Namespace inventory is incomplete or invalid.');
    }
    return inventory;
  }

  async readNamespace(
    name: string,
    signal?: AbortSignal,
    tenantId = this.scope?.delegatedTenant?.tenantId,
  ): Promise<(NamespaceObject & { tenantFullName?: string }) | undefined> {
    if (!isNamespaceName(name)) {
      throw new Error('Invalid namespace name.');
    }
    try {
      const body = await this.request<unknown>({ method: 'GET', path: `${NAMESPACE_PATH}/${name}`, signal });
      const namespace = parseNamespaceObject(body, name, tenantId);
      if (!namespace) {
        throw new Error('The API returned an invalid namespace or a different target.');
      }
      const tenant = (body as { system_metadata?: { tenant?: unknown } }).system_metadata?.tenant;
      return isManagedTenantId(tenant) ? { ...namespace, tenantFullName: tenant } : namespace;
    } catch (error) {
      if (error instanceof XCSHApiError && error.isNotFound && !error.isApiGroupNotFound) {
        return undefined;
      }
      throw error;
    }
  }

  async writeNamespace(write: NamespaceWrite, body: unknown, signal?: AbortSignal): Promise<number> {
    if (!isNamespaceName(write.name)) {
      throw new Error('Invalid namespace name.');
    }
    const objectPath = `${NAMESPACE_PATH}/${write.name}`;
    const response = await this.send({
      method: write.verb === 'update' ? 'PUT' : 'POST',
      path:
        write.verb === 'create'
          ? NAMESPACE_PATH
          : write.verb === 'delete'
            ? `${objectPath}/cascade_delete`
            : objectPath,
      body,
      signal,
    });
    return response.statusCode;
  }

  /**
   * Custom API endpoint request
   */
  async customRequest<T>(path: string, options: Partial<RequestOptions> = {}): Promise<T> {
    return this.request<T>({
      method: options.method || 'GET',
      path,
      body: options.body,
      queryParams: options.queryParams,
      timeout: options.timeout,
      signal: options.signal,
    });
  }

  /**
   * Get all sites from the system namespace
   */
  async getSites(): Promise<Site[]> {
    this.logger.debug('api.request.started');
    return this.list<Site>('system', 'sites');
  }

  /**
   * Get all Regional Edge sites
   */
  async getRegionalEdges(): Promise<Site[]> {
    const sites = await this.getSites();
    return sites.filter((site) => {
      const spec = site.get_spec || site.spec;
      return spec?.site_type === 'REGIONAL_EDGE';
    });
  }

  /**
   * Find a Regional Edge site by site code
   * Site codes appear in the site name (e.g., "ves-io-dc12-res" contains "dc12")
   * Note: F5-managed Regional Edge sites are visible in LIST but not accessible via GET
   */
  async findRegionalEdgeBySiteCode(siteCode: string): Promise<Site | undefined> {
    const allSites = await this.getSites();

    // Helper to get site name from root level or metadata
    const getSiteName = (site: Site): string | undefined => {
      const siteObj = site as unknown as Record<string, unknown>;
      return (siteObj.name as string) || site.metadata?.name;
    };

    // Find sites with the matching code in their name
    const lowerCode = siteCode.toLowerCase();
    return allSites.find((site) => {
      const name = getSiteName(site);
      return name?.toLowerCase().includes(lowerCode);
    });
  }

  /**
   * Check if the current user has permission to perform API operations.
   * Uses the evaluate-api-access endpoint for RBAC pre-checking.
   *
   * @param namespace - The namespace context for the operations
   * @param items - List of API operations to check (method + path)
   * @returns Promise resolving to true if ALL operations are permitted
   */
  async checkApiAccess(namespace: string, items: Array<{ method: string; path: string }>): Promise<boolean> {
    this.logger.debug('api.request.started');

    const request = {
      namespace,
      item_lists: [
        {
          list_id: 'permission_check',
          items: items.map((item) => ({
            method: item.method,
            path: item.path,
          })),
        },
      ],
    };

    try {
      const response = await this.request<{
        item_lists?: Array<{
          list_id: string;
          result: boolean;
          items?: Array<{ method: string; path: string; result: boolean }>;
        }>;
      }>({
        method: 'POST',
        path: '/api/web/namespaces/system/evaluate-api-access',
        body: request,
      });

      // Check if all operations are permitted
      const itemList = response.item_lists?.[0];
      const result = itemList?.result ?? false;
      this.logger.debug('api.request.completed');
      return result;
    } catch {
      this.logger.warn('api.access-check.failed');
      return false;
    }
  }

  /**
   * Delete a namespace and all resources within it (cascade delete).
   * This permanently removes the namespace and ALL configuration objects under it.
   *
   * @param namespaceName - Name of the namespace to delete
   */
  async cascadeDeleteNamespace(namespaceName: string): Promise<void> {
    this.logger.debug('api.request.started');

    await this.request<void>({
      method: 'POST',
      path: `/api/web/namespaces/${namespaceName}/cascade_delete`,
      body: {},
    });
  }

  /**
   * Make an authenticated HTTP request
   */
  private async request<T>(options: RequestOptions): Promise<T> {
    return (await this.requestWithStatus<T>(options)).body;
  }

  async requestWithStatus<T>(options: RequestOptions): Promise<{ status: number; body: T }> {
    const response = await this.send(options);

    // Handle response
    if (response.statusCode >= 200 && response.statusCode < 300) {
      if (!response.body || response.body.trim() === '') {
        return { status: response.statusCode, body: undefined as T };
      }
      try {
        return { status: response.statusCode, body: JSON.parse(response.body) as T };
      } catch {
        return { status: response.statusCode, body: response.body as unknown as T };
      }
    }

    if (response.statusCode === 401) {
      this.logger.error('api.request.unauthorized');
    }

    const classification =
      response.statusCode === 404 && /API Group could not be determined/i.test(response.body)
        ? 'api_group_not_found'
        : 'http_error';
    throw new XCSHApiError(response.statusCode, classification);
  }

  private async send(options: RequestOptions): Promise<HttpResponse> {
    const { method, path, body, queryParams, signal, timeout = this.defaultTimeout } = options;

    // Build URL with query parameters
    let fullPath = path;
    if (queryParams && Object.keys(queryParams).length > 0) {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(queryParams)) {
        if (Array.isArray(value)) {
          for (const v of value) {
            params.append(key, v);
          }
        } else {
          params.append(key, value);
        }
      }
      fullPath = `${path}?${params.toString()}`;
    }

    // A root-relative path beginning with `//` is parsed by the URL constructor as a
    // protocol-relative authority and hijacks the host (`//api/...` -> host `api`).
    // Collapse leading slashes for relative paths only; leave absolute URLs (and their
    // query strings) untouched.
    const safePath = /^[a-z][a-z0-9+.-]*:\/\//i.test(fullPath) ? fullPath : fullPath.replace(/^\/{2,}/, '/');
    const url = new URL(
      this.scope?.delegatedTenant && safePath.startsWith('/') ? `${this.baseUrl}${safePath}` : safePath,
      this.baseUrl,
    );
    if (this.scope) {
      if (url.origin !== new URL(this.baseUrl).origin || url.username || url.password || url.hash) {
        throw new Error('API request is outside the selected tenant origin.');
      }
      if (this.scope.delegatedTenant) {
        // Check the raw request as well as the parsed URL so normalization cannot hide an escape.
        assertDelegatedRequest(this.baseUrl, safePath.startsWith('/') ? `${this.baseUrl}${safePath}` : safePath);
      }
      this.scope.assertCurrent();
      await this.scope.verifyRoute(signal);
      this.scope.assertCurrent();
    }
    signal?.throwIfAborted();
    const headers = this.authProvider.getHeaders();
    const agent = this.authProvider.getHttpsAgent();

    return this.httpRequest(
      {
        hostname: url.hostname,
        port: url.port ? parseInt(url.port, 10) : 443,
        path: url.pathname + url.search,
        method,
        headers,
        agent,
        timeout,
        signal,
      },
      body,
    );
  }

  /**
   * Low-level HTTP request using Node.js https module
   */
  private httpRequest(options: https.RequestOptions, body?: unknown): Promise<HttpResponse> {
    return new Promise((resolve, reject) => {
      const req = https.request(options, (res) => {
        const chunks: Buffer[] = [];

        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });

        res.on('error', () => reject(new Error('API response was interrupted')));
        res.on('end', () => {
          const responseBody = Buffer.concat(chunks).toString('utf-8');
          const headers: Record<string, string | string[] | undefined> = {};

          for (const [key, value] of Object.entries(res.headers)) {
            headers[key] = value;
          }

          resolve({
            statusCode: res.statusCode || 500,
            body: responseBody,
            headers,
          });
        });
      });

      req.on('error', () => {
        this.logger.error('api.request.failed');
        reject(new Error('API request failed'));
      });

      req.on('timeout', () => {
        req.destroy();
        reject(new Error('Request timeout'));
      });

      if (body) {
        const bodyStr = typeof body === 'string' ? body : JSON.stringify(body);
        req.write(bodyStr);
      }

      req.end();
    });
  }
}
