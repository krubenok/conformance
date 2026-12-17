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
        arguments: outcomes
      });
    });
    expect(
      scenario
        .getChecks()
        .filter((c) => c.status === 'FAILURE')
        .map((c) => c.name)
    ).toEqual(['fetch', 'once', 'both', 'isolation', 'registry', 'error']);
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
