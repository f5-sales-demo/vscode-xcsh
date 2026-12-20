// Copyright (c) 2026 Robin Mordasiewicz. MIT License.

import type { ContextManager } from '../../config/contextManager';
import { prepareResourceMutation } from '../../services/resourceMutation';
import { XCSHApiError } from '../../utils/errors';

const scope = {
  name: 'profile',
  apiUrl: 'https://fixture.example.test',
  apiToken: 'fixture',
  defaultNamespace: 'apps',
};
const namespace = 'apps';
const name = 'sample';
const collection = '/api/config/namespaces/{namespace}/healthchecks';
const namedPath = '/api/config/namespaces/apps/healthchecks/sample';
const configuration = {
  metadata: { name, namespace, description: 'requested' },
  spec: { timeout: 5, tcp_health_check: {} },
};

function fixture() {
  const client = {
    readNamespace: jest.fn().mockResolvedValue({ metadata: { name: namespace } }),
    customRequest: jest.fn().mockResolvedValue(configuration),
    requestWithStatus: jest.fn().mockResolvedValue({ status: 200 }),
  };
  const assertActiveContext = jest.fn();
  const manager = { getClient: jest.fn().mockResolvedValue(client), assertActiveContext } as unknown as ContextManager;
  const prepare = (action: 'apply' | 'create' | 'update' | 'delete') =>
    prepareResourceMutation(manager, scope, { action, namespace, name, collection, body: configuration });
  return { client, prepare, assertActiveContext };
}

test.each([new XCSHApiError(403), new XCSHApiError(404, 'api_group_not_found'), new Error('Request timed out')])(
  'failed named GET cannot become an Apply create (%s)',
  async (error) => {
    const { client, prepare } = fixture();
    client.customRequest.mockRejectedValueOnce(error);
    await expect(prepare('apply')).rejects.toBe(error);
    expect(client.requestWithStatus).not.toHaveBeenCalled();
  },
);

test('malformed identity, duplicate create, and missing update all stop at preflight', async () => {
  const { client, prepare } = fixture();
  client.customRequest
    .mockResolvedValueOnce({ metadata: { name, namespace: 'wrong' }, spec: {} })
    .mockResolvedValueOnce(configuration)
    .mockRejectedValueOnce(new XCSHApiError(404));
  await expect(prepare('apply')).rejects.toThrow('requested resource');
  await expect(prepare('create')).rejects.toMatchObject({ statusCode: 409 });
  await expect(prepare('update')).rejects.toThrow('not found');
  expect(client.requestWithStatus).not.toHaveBeenCalled();
});

test('a replaced namespace or edited object invalidates approval', async () => {
  const { client, prepare, assertActiveContext } = fixture();
  const staleScope = await prepare('update');
  assertActiveContext.mockImplementationOnce(() => {
    throw new Error('scope changed');
  });
  await expect(staleScope.commit()).rejects.toThrow('scope changed');
  client.readNamespace.mockResolvedValueOnce({ metadata: { name: namespace }, uid: 'before' });
  const replacedNamespace = await prepare('update');
  client.readNamespace.mockResolvedValueOnce({ metadata: { name: namespace }, uid: 'after' });
  await expect(replacedNamespace.commit()).rejects.toThrow('changed during review');
  const staleObject = await prepare('update');
  client.customRequest.mockResolvedValueOnce({ ...configuration, resource_version: 'next' });
  await expect(staleObject.commit()).rejects.toThrow('changed during review');
  expect(client.requestWithStatus).not.toHaveBeenCalled();
});

test('Apply reconciles a lost create response and sends one write for one approval', async () => {
  const { client, prepare } = fixture();
  client.customRequest.mockRejectedValueOnce(new XCSHApiError(404)).mockRejectedValueOnce(new XCSHApiError(404));
  client.requestWithStatus.mockRejectedValueOnce(new Error('connection closed'));
  const approved = await prepare('apply');
  expect(approved.action).toBe('create');
  await expect(Promise.all([approved.commit(), approved.commit()])).resolves.toEqual(['created', 'created']);
  expect(client.requestWithStatus).toHaveBeenCalledTimes(1);
  expect(client.requestWithStatus).toHaveBeenCalledWith(
    expect.objectContaining({
      method: 'POST',
      path: '/api/config/namespaces/apps/healthchecks',
      body: configuration,
    }),
  );
  expect(client.customRequest.mock.calls.map(([path]) => path)).toEqual([namedPath, namedPath, namedPath]);
});

test('a repeated delete returns success after two absent reads without a DELETE', async () => {
  const { client, prepare } = fixture();
  client.customRequest.mockRejectedValue(new XCSHApiError(404));
  const reviewed = await prepare('delete');
  expect(reviewed.alreadyAbsent).toBe(true);
  await expect(reviewed.commit()).resolves.toBe('deleted');
  expect(client.requestWithStatus).not.toHaveBeenCalled();
});

test('readback rejects a persistent writable-field mismatch after at most five attempts', async () => {
  const { client, prepare } = fixture();
  client.customRequest.mockResolvedValue({ ...configuration, spec: { ...configuration.spec, timeout: 6 } });
  const reviewed = await prepare('update');
  await expect(reviewed.commit()).rejects.toThrow('configuration.spec.timeout');
  expect(client.customRequest).toHaveBeenCalledTimes(7);
  expect(client.requestWithStatus).toHaveBeenCalledTimes(1);
}, 10000);
