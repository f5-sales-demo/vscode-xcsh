// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ParsedSpecInfo } from './spec-parser';

type Schema = Record<string, unknown>;
interface Operation {
  requestBody?: { content?: Record<string, { schema?: Schema }> };
  responses?: Record<string, unknown>;
}
type PathOperations = Partial<Record<'get' | 'post' | 'put' | 'delete', Operation>>;
interface OpenAPISpec {
  paths?: Record<string, PathOperations>;
  components?: { schemas?: Record<string, Schema> };
}
type Route = { domain: string; notFound: boolean; post?: Schema; put?: Schema; delete?: true };
const namedConfiguration = /^\/api\/config(?:\/dns)?\/namespaces\/\{namespace\}\/[\w-]+\/\{name\}$/;
const schemaPrefix = '#/components/schemas/';

function writeSchema(operation?: Operation): Schema | undefined {
  return operation?.requestBody?.content?.['application/json']?.schema;
}

// Keep only schema keys used by the CLI's writable-field projection.
function projection(schema: Schema, schemas: Record<string, Schema>, referenced: Record<string, Schema>): Schema {
  const result: Schema = {};
  if (typeof schema.$ref === 'string' && schema.$ref.startsWith(schemaPrefix)) {
    const name = schema.$ref.slice(schemaPrefix.length);
    if (!Object.hasOwn(referenced, name)) {
      const definition = schemas[name];
      if (!definition) {
        throw new Error(`Missing mutation schema ${name}`);
      }
      referenced[name] = {};
      referenced[name] = projection(definition, schemas, referenced);
    }
    result.$ref = schema.$ref;
  }
  if (schema.readOnly === true) {
    result.readOnly = true;
  }
  if (schema['x-field-mutability'] === 'read-only') {
    result['x-field-mutability'] = 'read-only';
  }
  if (Array.isArray(schema.allOf)) {
    result.allOf = (schema.allOf as Schema[]).map((item) => projection(item, schemas, referenced));
  }
  if (schema.properties) {
    result.properties = Object.fromEntries(
      Object.entries(schema.properties as Record<string, Schema>).map(([key, child]) => [
        key,
        projection(child, schemas, referenced),
      ]),
    );
  }
  for (const key of ['items', 'additionalProperties']) {
    const child = schema[key];
    if (child && typeof child === 'object') {
      result[key] = projection(child as Schema, schemas, referenced);
    }
  }
  return result;
}

export function writeMutationCatalog(domainDir: string, output: string, resources: ParsedSpecInfo[]): void {
  const routes: Record<string, Route> = {};
  const schemas: Record<string, Record<string, Schema>> = {};
  const sources = new Map(resources.map((resource) => [resource.fullApiPath, resource.schemaFile]));
  for (const file of fs
    .readdirSync(domainDir)
    .filter((name) => name.endsWith('.json'))
    .sort()) {
    const spec = JSON.parse(fs.readFileSync(path.join(domainDir, file), 'utf8')) as OpenAPISpec;
    const operations = new Map<string, PathOperations>();
    for (const [template, entry] of Object.entries(spec.paths ?? {})) {
      const normalized = template.replace(/\{metadata\.(namespace|name)\}/g, '{$1}');
      operations.set(normalized, { ...operations.get(normalized), ...entry });
    }
    const domain = path.basename(file, '.json');
    for (const [named, entry] of operations) {
      if (!namedConfiguration.test(named) || !entry.get) {
        continue;
      }
      const collection = named.slice(0, -'/{name}'.length);
      const create = writeSchema(operations.get(collection)?.post);
      const update = writeSchema(entry.put);
      const notFound = Object.hasOwn(entry.get.responses ?? {}, '404');
      const remove = Boolean(entry.delete) && notFound;
      if (!create && !update && !remove) {
        continue;
      }
      const source = sources.get(collection);
      if (source ? source !== file : Boolean(routes[collection])) {
        continue;
      }
      schemas[domain] ??= Object.create(null) as Record<string, Schema>;
      const referenced = schemas[domain];
      const definitions = spec.components?.schemas ?? {};
      routes[collection] = {
        domain,
        notFound,
        ...(create && notFound && { post: projection(create, definitions, referenced) }),
        ...(update && { put: projection(update, definitions, referenced) }),
        ...(remove && { delete: true }),
      };
    }
  }
  if (!Object.keys(routes).length) {
    throw new Error('No named configuration operations were generated');
  }
  fs.writeFileSync(
    output,
    `// Generated from the pinned API specs. Do not edit.\n` +
      `export const mutationCatalog: unknown = JSON.parse(${JSON.stringify(JSON.stringify({ routes, schemas }))});\n`,
    'utf8',
  );
}
