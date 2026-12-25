import type { MockServer, ScenarioContext } from '../../mock-server';
import {
  DRAFT_PROTOCOL_VERSION,
  type Scenario,
  type ConformanceCheck
} from '../../types';
import { withTypedResults } from '../../validation/wire-schema';

// All replies have valid envelopes. Only a consumer that checks both schemas
// and protects the local registry can distinguish these outcomes.
const cases = {
  log: {
    result: 'Build failed.\nMissing file: main.ts',
    resultSchema: { type: 'string' },
    _meta: { 'io.modelcontextprotocol/ui': { private: true } }
  },
  valid: {
    result: 0,
    resultSchema: { $ref: 'urn:example:valid' },
    _meta: { 'io.modelcontextprotocol/ui': { private: true } }
  },
  advertised: { result: 'wrong', resultSchema: { type: 'string' } },
  runtime: { result: 0, resultSchema: { type: 'string' } },
  unresolved: { result: 0, resultSchema: { $ref: 'urn:example:valid' } },
  shadow: {
    result: 0,
    resultSchema: { $id: 'urn:mcp:image', type: 'integer' }
  },
  failure: {
    result: 'Rejected',
    isError: true,
    resultSchema: { type: 'string' }
  }
};

export class TypedClientScenario implements Scenario {
  name = 'typed-results-client';
  readonly source = { introducedIn: DRAFT_PROTOCOL_VERSION } as const;
  description = `SEP-3676. Discover all pages and invoke log, valid, advertised, runtime, unresolved, shadow and failure once each.
  Treat the calls as side-effecting. Call report with an argument per tool containing its native value, "rejected" on validation failure or "tool-error" on execution error.`;
  private server?: MockServer;
  private counts = new Map<string, number>();
  private discovered = false;
  private premature = false;
  private report: Record<string, unknown> = {};

  async start(ctx: ScenarioContext) {
    this.counts.clear();
    this.discovered = false;
    this.premature = false;
    this.report = {};
    this.server = await withTypedResults(() =>
      ctx.createServer({
        'tools/list': ({ cursor }) => {
          if (!cursor)
            return {
              tools: [
                {
                  name: 'report',
                  inputSchema: { type: 'object' },
                  outputSchema: { type: 'null' }
                }
              ],
              nextCursor: 'cases'
            };
          if (cursor !== 'cases') throw new Error('Unknown cursor');
          this.discovered = true;
          return {
            tools: Object.keys(cases).map((name) => ({
              name,
              inputSchema: { type: 'object' },
              outputSchema:
                name === 'log'
                  ? { type: 'string' }
                  : { type: 'integer', $id: 'urn:example:' + name }
            }))
          };
        },
        'tools/call': (params) => {
          const name = String(params.name);
          if (name === 'report') {
            this.report = (params.arguments ?? {}) as Record<string, unknown>;
            return { result: null, resultSchema: { type: 'null' } };
          }
          if (!Object.keys(cases).includes(name))
            throw new Error('Unknown tool');
          if (!this.discovered) this.premature = true;
          this.counts.set(name, (this.counts.get(name) ?? 0) + 1);
          return cases[name as keyof typeof cases];
        }
      })
    );
    return { serverUrl: this.server.url };
  }
  async stop() {
    await this.server?.close();
  }
  getChecks(): ConformanceCheck[] {
    const checks: [string, string, boolean][] = [
      [
        'fetch',
        'Discover definitions before invoking the tools',
        this.discovered &&
          !this.premature &&
          this.counts.size === Object.keys(cases).length
      ],
      [
        'once',
        'Invoke each side-effecting tool exactly once',
        Object.keys(cases).every((name) => this.counts.get(name) === 1)
      ],
      [
        'value',
        'Resolve the pinned absolute ID and return the native value',
        this.report.valid === 0
      ],
      [
        'log',
        'Preserve a successful multiline string as a native value',
        this.report.log === cases.log.result
      ],
      [
        'both',
        'Reject independent violations of either schema',
        this.report.advertised === 'rejected' &&
          this.report.runtime === 'rejected'
      ],
      [
        'isolation',
        'Reject a reference into another tool',
        this.report.unresolved === 'rejected'
      ],
      [
        'registry',
        'Reject an attempt to redefine a built-in identifier',
        this.report.shadow === 'rejected'
      ],
      [
        'error',
        'Surface an execution error outside the success schema',
        this.report.failure === 'tool-error'
      ]
    ];
    return checks.map(([name, description, pass]) => ({
      id: 'sep-3676-client-' + name,
      name,
      description,
      status: pass ? 'SUCCESS' : 'FAILURE',
      timestamp: new Date().toISOString(),
      errorMessage: pass ? undefined : description
    }));
  }
}
