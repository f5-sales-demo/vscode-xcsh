// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { ContextError, isNamespaceName } from '@f5-sales-demo/xcsh-f5-core/contexts';
import * as vscode from 'vscode';
import type { XCSHClient } from '../api/client';
import type { ResourceTypeInfo } from '../api/resourceTypes';
import type { ContextManager } from '../config/contextManager';
import { activeContextLocator, type XCSHContext } from '../config/contextTypes';
import { mutationCatalog } from '../generated/mutationCatalog';
import { XCSHApiError } from '../utils/errors';

type Fields = Record<string, unknown>;
type Action = 'create' | 'update' | 'delete';
type WriteMethod = 'POST' | 'PUT' | 'DELETE';
type MutationStatus = 'created' | 'updated' | 'deleted' | 'unchanged';

const catalog = mutationCatalog as {
  routes: Record<string, { domain: string; notFound: boolean; post?: Fields; put?: Fields; delete?: true }>;
  schemas: Record<string, Record<string, Fields>>;
};

const writes = new Map<string, Promise<MutationStatus>>();
const { createBody } = require('@f5-sales-demo/pi-resource-management/immutable-selection') as {
  createBody: (value: unknown, schema: Fields, spec: { components: { schemas?: Record<string, Fields> } }) => unknown;
};

export function resourceCollection(info: ResourceTypeInfo): string {
  const prefix = `/api/${info.apiBase ?? 'config'}${info.serviceSegment ? `/${info.serviceSegment}` : ''}`;
  return info.customGetPath?.replace(/\/\{name\}$/, '') ?? `${prefix}/namespaces/{namespace}/${info.apiPath}`;
}

function record(value: unknown): Fields | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : undefined;
}

function mismatch(actual: unknown, expected: unknown, field = 'configuration'): string | undefined {
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) {
      return field;
    }
    for (const [index, value] of expected.entries()) {
      const difference = mismatch(actual[index], value, `${field}[${index}]`);
      if (difference) {
        return difference;
      }
    }
    return;
  }
  const wanted = record(expected);
  if (!wanted) {
    return isDeepStrictEqual(actual, expected) ? undefined : field;
  }
  const observed = record(actual);
  if (!observed) {
    return field;
  }
  for (const [key, value] of Object.entries(wanted)) {
    const difference = mismatch(Object.hasOwn(observed, key) ? observed[key] : undefined, value, `${field}.${key}`);
    if (difference) {
      return difference;
    }
  }
  return undefined;
}

async function readResource(
  client: XCSHClient,
  path: string,
  identity: { namespace: string; name: string },
  notFound: boolean,
  signal: AbortSignal,
): Promise<Fields | undefined> {
  try {
    const response = record(await client.customRequest(path, { signal }));
    signal.throwIfAborted();
    const wrapped = record(response?.object) ?? record(response?.get_spec) ?? record(response?.replace_form);
    const metadata = record(response?.metadata) ?? record(wrapped?.metadata);
    const spec = record(response?.spec) ?? record(wrapped?.spec);
    if (
      !response ||
      metadata?.name !== identity.name ||
      metadata.namespace !== identity.namespace ||
      !spec ||
      (response.errors !== undefined && (!Array.isArray(response.errors) || response.errors.length > 0))
    ) {
      throw new ContextError(vscode.l10n.t('The named GET did not return the requested resource configuration.'));
    }
    return { ...response, metadata, spec };
  } catch (error) {
    signal.throwIfAborted();
    if (notFound && error instanceof XCSHApiError && error.isNotFound && !error.isApiGroupNotFound) {
      return undefined;
    }
    throw error;
  }
}

export interface ReviewedResourceMutation {
  action: Action;
  alreadyAbsent: boolean;
  readonly resource?: Fields;
  commit(): Promise<MutationStatus>;
}

export async function prepareResourceMutation(
  manager: ContextManager,
  context: XCSHContext,
  request: {
    action: Action | 'apply';
    collection: string;
    namespace: string;
    name: string;
    body?: unknown;
    reviewedConfiguration?: { metadata: unknown; spec: unknown };
  },
): Promise<ReviewedResourceMutation> {
  const { namespace, name, collection, body } = request;
  const route = catalog.routes[collection];
  const unsupported = () =>
    new ContextError(vscode.l10n.t('Verification is unavailable for this operation in the pinned API specifications.'));
  if (
    !route ||
    (request.action !== 'apply' &&
      !route[{ create: 'post', update: 'put', delete: 'delete' }[request.action] as 'post' | 'put' | 'delete'])
  ) {
    throw unsupported();
  }
  if (!isNamespaceName(namespace) || !name || name === '.' || name === '..' || /[\\/\p{Cc}]/u.test(name)) {
    throw new ContextError(vscode.l10n.t('The resource name or namespace is invalid.'));
  }
  const collectionPath = collection.replace('{namespace}', namespace);
  const namedPath = `${collectionPath}/${encodeURIComponent(name)}`;
  if (request.action !== 'delete') {
    const metadata = record(record(body)?.metadata);
    if (
      metadata?.name !== name ||
      (metadata.namespace && metadata.namespace !== namespace) ||
      !record(record(body)?.spec)
    ) {
      throw new ContextError(vscode.l10n.t('The payload must contain the target metadata and configuration.'));
    }
  }
  const client = await manager.getClient(activeContextLocator(context), context);
  const assertCurrent = () => manager.assertActiveContext(context);
  const read = (signal: AbortSignal) => readResource(client, namedPath, { namespace, name }, route.notFound, signal);
  const preflight = async () => {
    const signal = AbortSignal.timeout(5000);
    const targetNamespace = await client.readNamespace(namespace, signal);
    if (!targetNamespace) {
      assertCurrent();
      throw new ContextError(vscode.l10n.t('Namespace {0} was not found.', namespace));
    }
    assertCurrent();
    const resource = await read(signal);
    assertCurrent();
    return { namespaceUid: targetNamespace.uid, resource };
  };
  const approved = await preflight();
  const reviewed = approved.resource;
  if (
    request.reviewedConfiguration &&
    !isDeepStrictEqual(reviewed && { metadata: reviewed.metadata, spec: reviewed.spec }, request.reviewedConfiguration)
  ) {
    throw new ContextError(vscode.l10n.t('The resource changed since it was opened. Reopen it before saving.'));
  }
  const action = request.action === 'apply' ? (reviewed ? 'update' : 'create') : request.action;
  const method: WriteMethod = action === 'create' ? 'POST' : action === 'update' ? 'PUT' : 'DELETE';
  const schema = action === 'create' ? route.post : route.put;
  if (action !== 'delete' && !schema) {
    throw unsupported();
  }
  if (action === 'create' && reviewed) {
    throw new XCSHApiError(409);
  }
  if (action === 'update' && !reviewed) {
    throw new ContextError(vscode.l10n.t('The resource was not found. Refresh before updating.'));
  }
  const spec = { components: { schemas: catalog.schemas[route.domain] } };
  const payload =
    action !== 'delete' && schema
      ? createBody({ ...record(body), metadata: { ...record(record(body)?.metadata), name, namespace } }, schema, spec)
      : undefined;
  const compare = (actual: Fields) =>
    schema && mismatch(createBody(actual.create_form ?? actual, schema, spec), payload);
  let resource: Fields | undefined;
  const commit = async (): Promise<MutationStatus> => {
    assertCurrent();
    const latest = await preflight();
    if (!isDeepStrictEqual(latest, approved)) {
      throw new ContextError(vscode.l10n.t('The resource changed during review. Refresh and review it again.'));
    }
    const current = latest.resource;
    if (action === 'delete' && !current) {
      return 'deleted';
    }
    if (request.action === 'apply' && current && !compare(current)) {
      return 'unchanged';
    }
    assertCurrent();
    let status: number | undefined;
    try {
      ({ status } = await client.requestWithStatus({
        method,
        path: method === 'POST' ? collectionPath : namedPath,
        ...(payload !== undefined && { body: payload }),
        signal: AbortSignal.timeout(8000),
      }));
    } catch (error) {
      if (error instanceof XCSHApiError) {
        status = error.statusCode;
        if (status >= 400 && status < 500 && status !== 408) {
          throw new ContextError(
            vscode.l10n.t('The write was rejected with HTTP {0}. {1}', status, error.userFriendlyMessage),
          );
        }
      }
    }

    const deadline = AbortSignal.timeout(8000);
    let reason = vscode.l10n.t('Readback did not complete.');
    try {
      for (const wait of [0, 400, 800, 1600, 3200]) {
        if (wait) {
          await delay(wait, undefined, { signal: deadline });
        }
        assertCurrent();
        let actual: Fields | undefined;
        try {
          actual = await read(deadline);
        } catch (error) {
          reason =
            error instanceof XCSHApiError
              ? vscode.l10n.t('The named GET returned HTTP {0}.', error.statusCode)
              : error instanceof ContextError
                ? error.message
                : vscode.l10n.t('The named GET could not be completed.');
          if (
            deadline.aborted ||
            error instanceof ContextError ||
            (error instanceof XCSHApiError &&
              error.statusCode < 500 &&
              error.statusCode !== 429 &&
              error.statusCode !== 408)
          ) {
            break;
          }
          continue;
        }
        assertCurrent();
        if (action === 'delete') {
          if (!actual) {
            return 'deleted';
          }
          reason = vscode.l10n.t('The resource is still present.');
        } else if (actual) {
          const difference = compare(actual);
          if (!difference) {
            resource = actual;
            return action === 'create' ? 'created' : 'updated';
          }
          reason = vscode.l10n.t('The requested writable field {0} differed or was missing.', difference);
        } else {
          reason = vscode.l10n.t('The resource is absent.');
        }
      }
    } catch {
      reason = deadline.aborted
        ? vscode.l10n.t('Readback reached its deadline.')
        : vscode.l10n.t('Readback could not use the reviewed scope or configuration.');
    }
    const receipt =
      status === undefined
        ? vscode.l10n.t('The write did not return a response.')
        : vscode.l10n.t('The write returned HTTP {0}.', status);
    throw new ContextError(vscode.l10n.t('{0} The result is unverified. {1}', receipt, reason));
  };

  let result: Promise<MutationStatus> | undefined;
  const key = `${activeContextLocator(context)}:${namedPath}`;
  return {
    action,
    alreadyAbsent: action === 'delete' && !reviewed,
    get resource() {
      return resource;
    },
    commit: () => {
      if (!result) {
        const operation = (writes.get(key) ?? Promise.resolve()).catch(() => {}).then(commit);
        writes.set(key, operation);
        result = operation.finally(() => {
          if (writes.get(key) === operation) {
            writes.delete(key);
          }
        });
      }
      return result;
    },
  };
}
