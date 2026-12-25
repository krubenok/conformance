import { sendStatelessRequest } from '../../connection/stateless';
import { testScenarioContext } from '../../mock-server/testing';
import { DRAFT_PROTOCOL_VERSION } from '../../types';
import { withTypedResults } from '../../validation/wire-schema';
import { TypedClientScenario } from './typed-results';
import { validateTypedValue } from '../typed-validator';

it('detects premature calls, retries and clients that trust every response', async () => {
  const scenario = new TypedClientScenario();
  const { serverUrl } = await scenario.start(
    testScenarioContext(DRAFT_PROTOCOL_VERSION)
  );
  try {
    await withTypedResults(async () => {
      await sendStatelessRequest(serverUrl, 'tools/call', {
        name: 'advertised'
      });
      await sendStatelessRequest(serverUrl, 'tools/list');
      await sendStatelessRequest(serverUrl, 'tools/list', { cursor: 'cases' });
      const outcomes: Record<string, unknown> = {};
      for (const name of [
        'log',
        'valid',
        'advertised',
        'runtime',
        'unresolved',
        'shadow',
        'failure'
      ]) {
        const reply = await sendStatelessRequest(serverUrl, 'tools/call', {
          name
        });
        outcomes[name] = (reply.body?.result as { result: unknown }).result;
      }
      await sendStatelessRequest(serverUrl, 'tools/call', {
        name: 'report',
        arguments: { ...outcomes, log: JSON.stringify(outcomes.log) }
      });
    });
    const failed = scenario
      .getChecks()
      .filter((check) => check.status === 'FAILURE')
      .map((check) => check.name);
    expect(failed).toEqual(
      expect.arrayContaining([
        'fetch',
        'once',
        'pin',
        'log',
        'both',
        'isolation',
        'registry',
        'error',
        'bad-error',
        'envelope',
        'offline',
        'version',
        'media',
        'audience'
      ])
    );
    expect(
      scenario.getChecks().find((check) => check.name === 'refresh')?.status
    ).toBe('WARNING');
  } finally {
    await scenario.stop();
  }
});

it('keeps inline schema documents separate and rejects conflicting or unresolved references', () => {
  const rows = { $id: 'urn:example:rows', type: 'array', items: false };
  expect(() => validateTypedValue(rows, { ...rows }, [])).not.toThrow();
  expect(() => validateTypedValue(rows, { $id: rows.$id }, [])).toThrow();
  expect(() => validateTypedValue({}, { $ref: rows.$id }, [])).toThrow();
  expect(() => validateTypedValue({}, { $ref: '#' }, [])).toThrow();
  expect(() =>
    validateTypedValue({ $id: 'relative' }, { $ref: 'relative' }, [])
  ).toThrow();
  expect(() =>
    validateTypedValue({}, { $ref: 'https://example.invalid/schema' }, [])
  ).toThrow();
});

it('excludes audience from nested MCP content while preserving domain fields', () => {
  const schema = { type: 'array', items: { $ref: 'urn:mcp:content-block' } };
  const block = {
    type: 'resource_link',
    name: 'example',
    uri: 'file:///example'
  };
  const annotations = { audience: ['user'] };
  expect(() => validateTypedValue({}, schema, [block])).not.toThrow();
  expect(() =>
    validateTypedValue({}, schema, [{ ...block, annotations }])
  ).toThrow();
  expect(() => validateTypedValue({}, {}, { annotations })).not.toThrow();
});

it('checks inactive definitions without interpreting examples as schemas', () => {
  const id = 'urn:example:shared';
  const def = { $defs: { row: { $id: id, type: 'object' } } };
  expect(() =>
    validateTypedValue({}, { $defs: { unused: { $ref: id } } }, 0)
  ).toThrow();
  expect(() =>
    validateTypedValue(
      def,
      { $defs: { other: { $id: id, type: 'number' } } },
      0
    )
  ).toThrow();
  expect(() =>
    validateTypedValue(def, { examples: [{ $id: id, $ref: 'missing' }] }, 0)
  ).not.toThrow();
  expect(() =>
    validateTypedValue(
      {},
      {
        type: 'array',
        items: { $ref: '#/$defs/i' },
        $defs: { i: { type: 'integer' } }
      },
      [1]
    )
  ).not.toThrow();
});
