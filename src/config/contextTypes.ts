// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import { createHash } from 'node:crypto';
import type { ContextHandoff, DelegatedTenant } from '@f5-sales-demo/xcsh-f5-core/contexts';
import type * as vscode from 'vscode';
import type { XCSHClient } from '../api/client';

export interface XCSHContext {
  name: string;
  apiUrl: string;
  apiToken: string;
  defaultNamespace: string;
  delegatedAccess?: true;
  delegatedTenant?: DelegatedTenant;
  env?: Record<string, string>;
  sensitiveKeys?: string[];
  knowledgeSources?: KnowledgeSource[];
  includeSkills?: string[];
  excludeSkills?: string[];
  version?: number;
  metadata?: ContextMetadata;
}

interface KnowledgeSource {
  url: string;
  label?: string;
  type?: 'llms-txt' | 'skill-dir' | 'docs-site';
}

interface ContextMetadata {
  createdAt?: string;
  expiresAt?: string;
  lastRotatedAt?: string;
  rotateAfterDays?: number;
}

/** Resource document and Explorer handles are bound to the verified tenant. */
export function activeContextLocator(context: XCSHContext): string {
  const identity = [context.apiUrl, context.delegatedTenant?.tenantId ?? null];
  const scope = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  return `${context.name}.${scope}`;
}

export type TokenHealth = 'ok' | 'expiring' | 'expired';

export interface ContextManagerInterface {
  getActiveContext(): Promise<XCSHContext | null>;
  getContexts(): Promise<XCSHContext[]>;
  getClient(contextName: string): Promise<XCSHClient>;
  getHandoff?(): Promise<ContextHandoff & { revision: number; inheritedNamespace?: string }>;
  getLaunchHandoff?(): Promise<ContextHandoff & { revision: number; inheritedNamespace?: string }>;
  /** Whether the user has explicitly activated a context this session (session gate). */
  isSessionActivated(): boolean;
  onDidChangeContext: vscode.Event<void>;
}

export const CURRENT_SCHEMA_VERSION = 1;

interface SharedContextModule {
  readonly RESERVED_CONTEXT_NAMES: ReadonlySet<string>;
  isSafeContextName(name: string): boolean;
  normalizeApiUrl(apiUrl: string): string;
}

const sharedContext = require('@f5-sales-demo/pi-utils/xcsh-context-resolver') as SharedContextModule;
export const RESERVED_CONTEXT_NAMES = sharedContext.RESERVED_CONTEXT_NAMES;
export const isValidContextName = (name: string): boolean => sharedContext.isSafeContextName(name);

/**
 * Auth-env recognition shared with the xcsh shell via
 * `@f5-sales-demo/pi-utils/xcsh-env-names` — the single source of truth for
 * reserved control keys, the recognized web-console login credentials, and the
 * secret-detection rule. pi-utils ships ESM TypeScript; the extension compiles to
 * CommonJS and bundles it through the webpack `@f5-sales-demo` vendor rule, so
 * it is loaded with `require()` and described by local type shapes — the same
 * pattern `contextResolver.ts` uses.
 */
interface SharedEnvNamesModule {
  readonly XCSH_API_TOKEN: string;
  readonly XCSH_USERNAME: string;
  readonly XCSH_CONSOLE_PASSWORD: string;
  readonly AUTH_ENV_KEYS: readonly string[];
  readonly RESERVED_ENV_KEYS: ReadonlySet<string>;
  isInjectableContextEnvKey(key: string): boolean;
}

const sharedEnvNames = require('@f5-sales-demo/pi-utils/xcsh-env-names') as SharedEnvNamesModule;

/** Web-console login username key — a generic (non-reserved) env credential. */
export const XCSH_USERNAME = sharedEnvNames.XCSH_USERNAME;
export const XCSH_API_TOKEN = sharedEnvNames.XCSH_API_TOKEN;
/** Web-console login password key — a generic (non-reserved), sensitive env credential. */
export const XCSH_CONSOLE_PASSWORD = sharedEnvNames.XCSH_CONSOLE_PASSWORD;
/** Recognized web-console credentials, in display order (username, then password). */
export const AUTH_ENV_KEYS = sharedEnvNames.AUTH_ENV_KEYS;

/**
 * Control env vars owned by the context itself (apiUrl/apiToken/defaultNamespace)
 * or injected at activation. A context's custom `env` map must never set these —
 * they would be ignored or clobbered by the resolver. Shared with xcsh so both
 * hosts reject the same keys.
 */
const RESERVED_ENV_KEYS = sharedEnvNames.RESERVED_ENV_KEYS;

/**
 * True iff a context's `env` entry may be injected into a spawned subprocess.
 * Allowlist (default-deny): only XCSH_-namespaced, non-reserved keys. Project-local
 * context files are untrusted input, so anything outside the XCSH_ namespace
 * (LD_PRELOAD, NODE_OPTIONS, PATH, …) is refused and can never run code.
 */
export const isInjectableContextEnvKey = (key: string): boolean => sharedEnvNames.isInjectableContextEnvKey(key);

const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** A syntactically valid POSIX-style environment variable name. */
export function isValidEnvKey(key: string): boolean {
  return ENV_KEY_PATTERN.test(key);
}

export function isReservedEnvKey(key: string): boolean {
  return RESERVED_ENV_KEYS.has(key);
}

export function computeTokenHealth(expiresAt: string | undefined): TokenHealth {
  if (!expiresAt) {
    return 'ok';
  }
  const now = Date.now();
  const expiry = new Date(expiresAt).getTime();
  if (expiry <= now) {
    return 'expired';
  }
  const sevenDays = 7 * 24 * 60 * 60 * 1000;
  if (expiry - now <= sevenDays) {
    return 'expiring';
  }
  return 'ok';
}

/**
 * Normalize an API URL to its origin (`https://host[:port]`) — the canonical
 * stored form for a context endpoint.
 *
 * The stored value must be the bare origin only: no path, query, fragment, or
 * trailing slash. Callers append `/api/...` (and any other path patterns)
 * themselves when making requests, so the endpoint stays a single consistent
 * value that other tooling (e.g. the xcsh CLI, or a browser-automation login
 * URL that cannot carry a suffix) can reuse.
 *
 * This also defuses the protocol-relative host collapse: a pasted browser URL
 * (e.g. `https://host/web/home?iss=...`) or a trailing slash would otherwise
 * survive and corrupt the shared library's `${apiUrl}${path}` join, where a
 * leading `//` in the result is parsed by `new URL()` as an authority and
 * collapses the request host to a bare label (e.g. `api`).
 */
export function normalizeApiUrl(apiUrl: string): string {
  return sharedContext.normalizeApiUrl(apiUrl);
}

export function deriveTenantFromUrl(apiUrl: string): string | null {
  try {
    const hostname = new URL(apiUrl).hostname;
    const parts = hostname.split('.');
    if (parts.length < 2) {
      return null;
    }
    const first = parts[0];
    return first !== undefined ? first.toLowerCase() : null;
  } catch {
    return null;
  }
}
