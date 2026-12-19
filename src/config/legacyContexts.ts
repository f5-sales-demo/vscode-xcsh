// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import * as fs from 'node:fs';
import { savedContextOrigin } from '@f5-sales-demo/xcsh-f5-core/contexts';
import type * as vscode from 'vscode';
import { isReservedEnvKey, isValidContextName, isValidEnvKey, type XCSHContext } from './contextTypes';

const SECRET_SENTINEL = '<SECRET_STORAGE>';
const SECRET_KEY_PREFIX = 'xcsh.context.credentials.';
const CREDENTIAL_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface ContextSecretPayload {
  apiToken: string;
  env: Record<string, string>;
}

interface LegacyStoredContext extends Omit<XCSHContext, 'apiToken' | 'env'> {
  apiToken: typeof SECRET_SENTINEL;
  credentialId: string;
  env?: Record<string, typeof SECRET_SENTINEL>;
}

export function readLegacyFile(file: string): string {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (!fs.fstatSync(fd).isFile()) {
      throw new Error('Expected a regular legacy context file.');
    }
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

export class LegacyContexts {
  constructor(private readonly secretStorage: Pick<vscode.SecretStorage, 'get' | 'delete'>) {}

  async read(raw: string, name: string) {
    const value: unknown = JSON.parse(raw);
    const stored = this.parseLegacyStoredContext(value, name);
    return stored
      ? { context: await this.hydrateContext(stored), secret: this.secretKey(stored.credentialId) }
      : { context: this.parseCanonicalContext(value, name), secret: undefined };
  }

  async retireSecret(key: string): Promise<void> {
    await this.secretStorage.delete(key);
  }

  private secretKey(credentialId: string): string {
    return `${SECRET_KEY_PREFIX}${credentialId}`;
  }

  private isStringRecord(value: unknown): value is Record<string, string> {
    return (
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value) &&
      Object.values(value).every((entry) => typeof entry === 'string')
    );
  }

  private parseLegacyStoredContext(value: unknown, expectedName?: string): LegacyStoredContext | null {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return null;
    }
    const candidate = value as Record<string, unknown>;
    const apiUrl = typeof candidate.apiUrl === 'string' && savedContextOrigin(candidate.apiUrl);
    if (
      typeof candidate.name !== 'string' ||
      !isValidContextName(candidate.name) ||
      (expectedName !== undefined && candidate.name !== expectedName) ||
      !apiUrl ||
      candidate.apiToken !== SECRET_SENTINEL ||
      typeof candidate.credentialId !== 'string' ||
      !CREDENTIAL_ID_PATTERN.test(candidate.credentialId) ||
      typeof candidate.defaultNamespace !== 'string'
    ) {
      return null;
    }
    if (candidate.env !== undefined) {
      if (!this.isStringRecord(candidate.env)) {
        return null;
      }
      for (const [key, entry] of Object.entries(candidate.env)) {
        if (!isValidEnvKey(key) || isReservedEnvKey(key) || entry !== SECRET_SENTINEL) {
          return null;
        }
      }
    }
    return { ...candidate, apiUrl } as unknown as LegacyStoredContext;
  }

  private parseCanonicalContext(value: unknown, expectedName?: string): XCSHContext | null {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      return null;
    }
    const candidate = value as Record<string, unknown>;
    const apiUrl = typeof candidate.apiUrl === 'string' && savedContextOrigin(candidate.apiUrl);
    if (
      typeof candidate.name !== 'string' ||
      !isValidContextName(candidate.name) ||
      (expectedName !== undefined && candidate.name !== expectedName) ||
      !apiUrl ||
      typeof candidate.apiToken !== 'string' ||
      candidate.apiToken === SECRET_SENTINEL ||
      candidate.apiToken.trim().length === 0 ||
      typeof candidate.defaultNamespace !== 'string' ||
      (candidate.version !== undefined && (typeof candidate.version !== 'number' || candidate.version > 3))
    ) {
      return null;
    }
    if (candidate.env !== undefined) {
      if (!this.isStringRecord(candidate.env)) {
        return null;
      }
      if (Object.keys(candidate.env).some((key) => !isValidEnvKey(key) || isReservedEnvKey(key))) {
        return null;
      }
    }
    if (
      candidate.sensitiveKeys !== undefined &&
      (!Array.isArray(candidate.sensitiveKeys) || candidate.sensitiveKeys.some((key) => typeof key !== 'string'))
    ) {
      return null;
    }
    const { $schema: _schema, credentialId: _credentialId, ...context } = candidate;
    void _schema;
    void _credentialId;
    return { ...context, apiUrl } as unknown as XCSHContext;
  }

  private parseSecretPayload(raw: string, expectedEnvKeys: readonly string[]): ContextSecretPayload | null {
    try {
      const value: unknown = JSON.parse(raw);
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return null;
      }
      const candidate = value as Record<string, unknown>;
      if (
        typeof candidate.apiToken !== 'string' ||
        candidate.apiToken.trim().length === 0 ||
        !this.isStringRecord(candidate.env)
      ) {
        return null;
      }
      const actualKeys = Object.keys(candidate.env).sort();
      const expectedKeys = [...expectedEnvKeys].sort();
      if (actualKeys.length !== expectedKeys.length || actualKeys.some((key, index) => key !== expectedKeys[index])) {
        return null;
      }
      return { apiToken: candidate.apiToken, env: candidate.env };
    } catch {
      return null;
    }
  }

  private async hydrateContext(stored: LegacyStoredContext): Promise<XCSHContext | null> {
    const raw = await this.secretStorage.get(this.secretKey(stored.credentialId));
    if (!raw) {
      return null;
    }
    const payload = this.parseSecretPayload(raw, Object.keys(stored.env ?? {}));
    if (!payload) {
      return null;
    }
    const { env: _storedEnv, credentialId: _credentialId, ...nonSecret } = stored;
    void _storedEnv;
    void _credentialId;
    return {
      ...nonSecret,
      apiToken: payload.apiToken,
      ...(Object.keys(payload.env).length > 0 ? { env: payload.env } : {}),
    };
  }
}
