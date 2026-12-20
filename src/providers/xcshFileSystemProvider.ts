// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import * as vscode from 'vscode';
import { RESOURCE_TYPES } from '../api/resourceTypes';
import type { ContextManager } from '../config/contextManager';
import type { XCSHContext } from '../config/contextTypes';
import { prepareResourceMutation, resourceCollection } from '../services/resourceMutation';
import { showError, showInfo } from '../utils/errors';
import { getLocalizedDisplayName } from '../utils/l10nHelpers';
import { getLogger } from '../utils/logger';

const logger = getLogger();

/**
 * Parsed F5 XC URI components
 */
interface XCSHUri {
  profileName: string;
  namespace: string;
  resourceType: string;
  resourceName: string;
}

interface RemoteFile {
  data: Uint8Array;
  mtime: number;
  ctime: number;
  scope: XCSHContext;
  configuration: { metadata: unknown; spec: unknown };
}

/**
 * Virtual file system provider for F5 XC resources.
 * Allows editing resources with Cmd+S saving directly to F5 XC API.
 *
 * URI format: xcsh://profile/namespace/resourceType/resourceName.json
 */
export class XCSHFileSystemProvider implements vscode.FileSystemProvider {
  private readonly _onDidChangeFile = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this._onDidChangeFile.event;

  private readonly files = new Map<string, RemoteFile>();
  private readonly pendingReads = new Map<string, Promise<RemoteFile>>();

  constructor(
    private readonly contextManager: ContextManager,
    private readonly onResourceUpdated?: () => void,
  ) {}

  /**
   * Parse an F5 XC URI into its components
   */
  private parseUri(uri: vscode.Uri): XCSHUri {
    // URI format: xcsh://profile/namespace/resourceType/resourceName.json
    // The profile is in the authority, path contains namespace/resourceType/resourceName.json
    const profileName = uri.authority;
    const parts = uri.path.split('/').filter((p) => p.length > 0);

    if (!profileName || parts.length !== 3) {
      throw vscode.FileSystemError.FileNotFound(
        `Invalid xcsh URI format: ${uri.toString()}. Expected: xcsh://profile/namespace/resourceType/resourceName.json`,
      );
    }

    const namespace = parts[0] as string;
    const resourceType = parts[1] as string;
    const resourceNameWithExt = parts[2] as string;
    const resourceName = resourceNameWithExt.replace(/\.json$/, '');

    return { profileName, namespace, resourceType, resourceName };
  }

  /**
   * Create an F5 XC URI from components
   */
  static createUri(profileName: string, namespace: string, resourceType: string, resourceName: string): vscode.Uri {
    return vscode.Uri.parse(`xcsh://${profileName}/${namespace}/${resourceType}/${resourceName}.json`);
  }

  watch(): vscode.Disposable {
    // Not implementing file watching for remote resources
    return new vscode.Disposable(() => {});
  }

  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    const file = await this.getFile(uri);
    return { type: vscode.FileType.File, ctime: file.ctime, mtime: file.mtime, size: file.data.length };
  }

  readDirectory(): [string, vscode.FileType][] {
    // Not implementing directory listing
    return [];
  }

  createDirectory(): void {
    // Not implementing directory creation
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    return (await this.getFile(uri)).data;
  }

  private async getFile(uri: vscode.Uri): Promise<RemoteFile> {
    const key = uri.toString();
    const cached = this.files.get(key);
    if (cached) {
      return cached;
    }
    const pending = this.pendingReads.get(key);
    if (pending) {
      return pending;
    }
    // VS Code can request stat and content concurrently. Both need the same initial snapshot.
    const operation = this.fetchFile(uri)
      .then((file) => {
        if (this.pendingReads.get(key) === operation) {
          this.files.set(key, file);
        }
        return file;
      })
      .finally(() => {
        if (this.pendingReads.get(key) === operation) {
          this.pendingReads.delete(key);
        }
      });
    this.pendingReads.set(key, operation);
    return operation;
  }

  private async fetchFile(uri: vscode.Uri): Promise<RemoteFile> {
    const { profileName, namespace, resourceType, resourceName } = this.parseUri(uri);

    const resourceTypeInfo = RESOURCE_TYPES[resourceType];
    if (!resourceTypeInfo) {
      throw vscode.FileSystemError.FileNotFound(`Unknown resource type: ${resourceType}`);
    }

    try {
      const scope = await this.contextManager.getActiveContext();
      if (!scope) {
        throw vscode.FileSystemError.NoPermissions('Select a verified XC scope.');
      }
      const client = await this.contextManager.getClient(profileName, scope);

      // Get the full resource (without GET_RSP_FORMAT_FOR_REPLACE which returns spec-only)
      const response = await client.getWithOptions(namespace, resourceTypeInfo.apiPath, resourceName, {
        apiBase: resourceTypeInfo.apiBase,
        serviceSegment: resourceTypeInfo.serviceSegment,
        customGetPath: resourceTypeInfo.customGetPath,
      });
      this.contextManager.assertActiveContext(scope);

      // Handle different F5 XC API response structures
      const responseAny = response as unknown as Record<string, unknown>;

      // Extract metadata and spec from the response
      let metadata: Record<string, unknown> | undefined;
      let spec: Record<string, unknown> | undefined;

      if (responseAny.metadata && responseAny.spec) {
        // Direct format: { metadata, spec, ... }
        metadata = responseAny.metadata as Record<string, unknown>;
        spec = responseAny.spec as Record<string, unknown>;
      } else if (responseAny.object) {
        // Wrapped in object: { object: { metadata, spec } }
        const obj = responseAny.object as Record<string, unknown>;
        metadata = obj.metadata as Record<string, unknown>;
        spec = obj.spec as Record<string, unknown>;
      } else if (responseAny.replace_form) {
        // replace_form wrapper: { metadata: {...}, replace_form: { spec: {...} } }
        // OR: { replace_form: { metadata: {...}, spec: {...} } }
        const replaceForm = responseAny.replace_form as Record<string, unknown>;

        // Check if metadata is at root level alongside replace_form
        if (responseAny.metadata) {
          metadata = responseAny.metadata as Record<string, unknown>;
          spec = replaceForm.spec as Record<string, unknown>;
        } else if (replaceForm.metadata && replaceForm.spec) {
          // Both inside replace_form
          metadata = replaceForm.metadata as Record<string, unknown>;
          spec = replaceForm.spec as Record<string, unknown>;
        } else if (replaceForm.spec) {
          // Only spec in replace_form - construct minimal metadata from URI
          spec = replaceForm.spec as Record<string, unknown>;
          metadata = {
            name: resourceName,
            namespace: namespace,
          };
        }
      } else if (responseAny.get_spec) {
        // get_spec might contain the full resource or just spec
        const getSpec = responseAny.get_spec as Record<string, unknown>;
        if (getSpec.metadata && getSpec.spec) {
          metadata = getSpec.metadata as Record<string, unknown>;
          spec = getSpec.spec as Record<string, unknown>;
        }
      }

      // If we couldn't find metadata/spec, fail gracefully
      if (!metadata || !spec) {
        logger.error('resource.operation.failed');
        throw new Error('API response does not contain expected metadata and spec fields');
      }

      // Build the editable resource with kind, metadata, and spec
      const resource = { kind: resourceType, metadata, spec };

      const content = JSON.stringify(resource, null, 2);
      const data = new TextEncoder().encode(content);

      const now = Date.now();
      return { data, ctime: now, mtime: now, scope, configuration: { metadata, spec } };
    } catch {
      logger.error('resource.operation.failed');
      throw vscode.FileSystemError.FileNotFound(uri);
    }
  }

  async writeFile(
    uri: vscode.Uri,
    content: Uint8Array,
    _options: { create: boolean; overwrite: boolean },
  ): Promise<void> {
    const { namespace, resourceType, resourceName } = this.parseUri(uri);

    const resourceTypeInfo = RESOURCE_TYPES[resourceType];
    if (!resourceTypeInfo) {
      throw vscode.FileSystemError.FileNotFound(`Unknown resource type: ${resourceType}`);
    }

    // Parse the content as JSON
    let parsedContent: Record<string, unknown>;
    let text: string;
    try {
      text = new TextDecoder().decode(content);
      parsedContent = JSON.parse(text) as Record<string, unknown>;
    } catch {
      showError('Invalid JSON content');
      throw vscode.FileSystemError.NoPermissions('Invalid JSON content');
    }

    // Extract metadata and spec - the only fields needed for replace
    // Handle case where content might be wrapped in a response structure
    let metadata = parsedContent.metadata as Record<string, unknown> | undefined;
    let spec = parsedContent.spec as Record<string, unknown> | undefined;

    // If no direct metadata/spec, check for common wrapper patterns
    if (!metadata || !spec) {
      // Try common F5 XC API wrapper keys
      const wrapperKeys = ['object', 'get_spec', 'replace_spec', 'create_form', 'replace_form'];
      for (const key of wrapperKeys) {
        const wrapper = parsedContent[key] as Record<string, unknown> | undefined;
        if (wrapper?.metadata && wrapper.spec) {
          metadata = wrapper.metadata as Record<string, unknown>;
          spec = wrapper.spec as Record<string, unknown>;
          break;
        }
      }
    }

    // If still not found, try searching all top-level keys for an object with metadata/spec
    if (!metadata || !spec) {
      for (const key of Object.keys(parsedContent)) {
        const value = parsedContent[key];
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          const obj = value as Record<string, unknown>;
          if (obj.metadata && obj.spec) {
            metadata = obj.metadata as Record<string, unknown>;
            spec = obj.spec as Record<string, unknown>;
            break;
          }
        }
      }
    }

    // Validate required fields exist
    if (!metadata) {
      showError('Resource must have a metadata field');
      throw vscode.FileSystemError.NoPermissions('Missing metadata field');
    }

    if (!spec) {
      showError('Resource must have a spec field');
      throw vscode.FileSystemError.NoPermissions('Missing spec field');
    }

    // Validate metadata matches URI
    const metadataName = metadata.name as string | undefined;
    const metadataNamespace = metadata.namespace as string | undefined;

    if (metadataName && metadataName !== resourceName) {
      showError('Resource name in JSON does not match the file name');
      throw vscode.FileSystemError.NoPermissions('Resource name mismatch');
    }

    if (metadataNamespace && metadataNamespace !== namespace) {
      showError('Namespace in JSON does not match the file path');
      throw vscode.FileSystemError.NoPermissions('Namespace mismatch');
    }

    // Build the request body with only metadata and spec (strip system_metadata, status, etc.)
    try {
      const key = uri.toString();
      const original = this.files.get(key);
      if (!original) {
        throw vscode.FileSystemError.NoPermissions('Reopen the resource before saving.');
      }
      const review = await prepareResourceMutation(this.contextManager, original.scope, {
        action: 'update',
        collection: resourceCollection(resourceTypeInfo),
        namespace,
        name: resourceName,
        body: { metadata: { ...metadata, name: resourceName, namespace }, spec },
        reviewedConfiguration: original.configuration,
      });

      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Saving ${resourceName}...`,
          cancellable: false,
        },
        () => review.commit(),
      );

      if (this.files.get(key) === original) {
        this.files.set(key, {
          ...original,
          data: content,
          mtime: Math.max(Date.now(), original.mtime + 1),
          configuration: { metadata: review.resource?.metadata, spec: review.resource?.spec },
        });
      }

      showInfo(vscode.l10n.t('Saved {0}: {1}', getLocalizedDisplayName(resourceTypeInfo.displayName), resourceName));
      logger.info('resource.operation.completed');

      // Notify that resource was updated (for tree refresh)
      if (this.onResourceUpdated) {
        this.onResourceUpdated();
      }
    } catch (error) {
      const err = error as Error;
      logger.error('resource.operation.failed');
      throw vscode.FileSystemError.NoPermissions(err.message);
    }
  }

  delete(uri: vscode.Uri): void {
    this.clearCache(uri);
  }

  rename(): void {
    throw vscode.FileSystemError.NoPermissions('Renaming F5 XC resources is not supported');
  }

  /**
   * Clear cached content for a URI (useful when refreshing)
   */
  clearCache(uri?: vscode.Uri): void {
    if (uri) {
      const key = uri.toString();
      this.files.delete(key);
      this.pendingReads.delete(key);
    } else {
      this.files.clear();
      this.pendingReads.clear();
    }
  }
}
