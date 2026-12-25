import {
  buildStandardHeaders,
  withRequestMeta
} from '../../connection/stateless';
import { JsonRpcError } from '../../connection';
import { DRAFT_PROTOCOL_VERSION } from '../../types';
import {
  TYPED_REVISION,
  withTypedResults,
  wireSchemaErrors
} from '../../validation/wire-schema';
import { TypedResultsScenario } from './typed-results';

it('isolates the proposed tool envelope from other draft traffic', async () => {
  const errors = (value: unknown) =>
    wireSchemaErrors(
      DRAFT_PROTOCOL_VERSION,
      {
        jsonrpc: '2.0',
        id: 1,
        result: { resultType: 'complete', ...(value as object) }
      },
      'tools/call'
    );
  const valid = { result: null, resultSchema: { type: 'null' } };
  await withTypedResults(async () => {
    expect(errors(valid)).toEqual([]);
    expect(
      errors({ ...valid, annotations: { audience: ['user'] } })
    ).not.toEqual([]);
    expect(errors({ ...valid, content: [] })).not.toEqual([]);
    expect(errors({ resultSchema: {} })).not.toEqual([]);
  });
  expect(errors(valid)).not.toEqual([]);
});

it('rejects a broken server even when each value has the expected JSON shape', async () => {
  const checks = await new TypedResultsScenario().run({
    serverUrl: 'http://localhost',
    specVersion: DRAFT_PROTOCOL_VERSION,
    connect: async () => ({
      notifications: [],
      close: async () => {},
      discover: async () => ({}),
      async request<R>(
        method: string,
        params?: Record<string, unknown>
      ): Promise<R> {
        if (method === 'tools/list')
          return {
            tools: [
              { name: 'typed_lookup', outputSchema: { type: 'string' } },
              { name: 'typed_notify', outputSchema: { type: 'null' } },
              { name: 'typed_query', outputSchema: {} },
              { name: 'typed_log', outputSchema: { type: 'string' } },
              { name: 'typed_media', outputSchema: { $ref: 'urn:mcp:image' } }
            ].map((tool) => ({ ...tool, inputSchema: { type: 'object' } }))
          } as R;
        switch (params?.name) {
          case 'typed_lookup':
            return {
              resultType: 'complete',
              result: 0,
              resultSchema: { type: 'integer' }
            } as R;
          case 'typed_notify':
            return {
              resultType: 'complete',
              result: null,
              resultSchema: { type: 'string' }
            } as R;
          case 'typed_log':
            return {
              result: JSON.stringify('Build failed.\nMissing file: main.ts'),
              resultSchema: { type: 'string' }
            } as R;
          case 'typed_query':
            return {
              result: [],
              content: [],
              resultSchema: { type: 'array', items: { type: 'integer' } }
            } as R;
          default:
            throw new JsonRpcError(-32602, 'Unknown tool');
        }
      }
    })
  });
  const failed = checks
    .filter((check) => check.status === 'FAILURE')
    .map((check) => check.id);
  expect(failed).toEqual(
    expect.arrayContaining([
      'sep-3676-lookup',
      'sep-3676-notify',
      'sep-3676-log',
      'sep-3676-query',
      'sep-3676-media',
      'sep-3676-execution-error',
      'sep-3676-discovery',
      'sep-3676-revision',
      'sep-3676-pause'
    ])
  );
  expect(
    checks.find((check) => check.name === 'pause')?.details?.untestable
  ).toBe(true);
  expect(checks.find((check) => check.name === 'narrow')?.status).toBe(
    'WARNING'
  );
  expect(checks.find((check) => check.name === 'unknown')?.status).toBe(
    'SUCCESS'
  );
});

it('scopes the version to the typed scenario across concurrent requests', async () => {
  const read = async () => {
    await Promise.resolve();
    const header = buildStandardHeaders('tools/list', {})[
      'MCP-Protocol-Version'
    ];
    const meta = withRequestMeta({})._meta as Record<string, unknown>;
    return [header, meta['io.modelcontextprotocol/protocolVersion']];
  };
  expect(await Promise.all([withTypedResults(read), read()])).toEqual([
    [TYPED_REVISION, TYPED_REVISION],
    [DRAFT_PROTOCOL_VERSION, DRAFT_PROTOCOL_VERSION]
  ]);
});

it('requires an object-valued schema on every typed discovery page only', async () => {
  const errors = (extra: Record<string, unknown>) =>
    wireSchemaErrors(
      DRAFT_PROTOCOL_VERSION,
      {
        jsonrpc: '2.0',
        id: 1,
        result: {
          resultType: 'complete',
          cacheScope: 'private',
          ttlMs: 0,
          tools: [{ name: 'probe', inputSchema: { type: 'object' }, ...extra }]
        }
      },
      'tools/list'
    );
  await withTypedResults(async () => {
    expect(errors({})).not.toEqual([]);
    expect(errors({ outputSchema: false })).not.toEqual([]);
    expect(errors({ outputSchema: {} })).toEqual([]);
  });
  expect(errors({})).toEqual([]);
});
