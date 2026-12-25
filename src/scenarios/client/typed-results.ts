import express from 'express';
import { once } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import {
  validateStatelessRequest,
  withRequiredDraftResultFields
} from '../../mock-server/stateless';
import {
  DRAFT_PROTOCOL_VERSION,
  type Scenario,
  type ConformanceCheck
} from '../../types';
import {
  TYPED_REVISION,
  validateWireMessage,
  withTypedResults
} from '../../validation/wire-schema';
import { typedSpec, mixed, ref } from '../typed-validator';
import { untestableCheck } from '../untestable';

type Schema = Record<string, unknown>;
const integer = { type: 'integer' };
const string = { type: 'string' };
const hidden = { 'io.modelcontextprotocol/ui': { private: true } };
const content = { type: 'array', items: ref('content-block') };
const rows = {
  type: 'array',
  items: { type: 'object', properties: { id: integer }, required: ['id'] }
};
const log = 'Build failed.\nMissing file: main.ts';
const inline = { $id: 'urn:example:inline', type: 'boolean' };
const valid = {
  $id: 'urn:example:valid',
  $defs: { number: integer },
  $ref: '#/$defs/number'
};
const mixedRuntime = {
  type: 'array',
  prefixItems: [
    string,
    ref('audio'),
    ref('image'),
    ref('resource-link'),
    ref('embedded-resource'),
    ref('content-block')
  ],
  minItems: 6,
  items: false
};
const ok = (result: unknown, resultSchema: Schema) => ({
  result,
  resultSchema
});
const failure = { result: 'Rejected', isError: true, resultSchema: string };

// The diagnostic client reports native results or the kind of rejection.
// No sentinel is a valid success value for the corresponding tool.
const cases: Record<string, [Schema, Schema]> = {
  log: [string, { ...ok(log, string), _meta: hidden }],
  valid: [
    valid,
    { ...ok(0, { $ref: 'urn:example:valid#/$defs/number' }), _meta: hidden }
  ],
  inline: [inline, ok(false, { ...inline })],
  dynamic: [{}, ok([], rows)],
  nothing: [{ type: 'null' }, ok(null, { type: 'null' })],
  mixed: [
    content,
    ok(
      mixed.map((block) =>
        typeof block === 'string' ? block : { ...block, _meta: hidden }
      ),
      mixedRuntime
    )
  ],
  domain: [
    { type: 'object' },
    ok(
      { audience: 'developers', annotations: { audience: ['internal'] } },
      { type: 'object' }
    )
  ],
  advertised: [integer, ok('wrong', string)],
  runtime: [integer, ok(0, string)],
  unresolved: [integer, ok(0, { $ref: 'urn:example:valid' })],
  relative: [{ $id: 'relative', ...integer }, ok(0, { $ref: 'relative' })],
  bare: [integer, ok(0, { $ref: '#' })],
  conflict: [
    { $id: 'urn:example:conflict', ...integer },
    ok(0, { $id: 'urn:example:conflict', type: 'number' })
  ],
  inactive: [
    integer,
    ok(0, { $defs: { missing: { $ref: 'urn:example:missing' } } })
  ],
  nestedConflict: [
    { $defs: { previous: { $id: 'urn:example:nested', ...integer } } },
    ok(0, { $defs: { next: { $id: 'urn:example:nested', ...string } } })
  ],
  shadow: [
    integer,
    ok(0, { $defs: { bad: { $id: 'urn:mcp:image' } }, ...integer })
  ],
  badMedia: [content, ok([{ type: 'image' }], content)],
  audience: [
    content,
    ok([{ ...mixed[3], annotations: { audience: ['user'] } }], content)
  ],
  failure: [integer, failure],
  errorValue: [integer, { ...failure, result: 0 }],
  errorSchema: [
    integer,
    { ...failure, resultSchema: { ...string, title: 'wrong' } }
  ],
  pin: [integer, ok(7, integer)]
};
// Only these deliberately malformed fixtures bypass the normal result
// schema check. The surrounding server and incoming requests are validated.
const malformed: Record<string, Schema> = {
  missingValue: { resultSchema: integer },
  missingSchema: { result: 0 },
  legacy: { content: [] },
  both: { ...ok(0, integer), content: [] },
  structured: { ...ok(0, integer), structuredContent: {} },
  badSchema: { result: 0, resultSchema: false },
  envelopeAudience: { ...ok(0, integer), annotations: { audience: ['user'] } }
};
const names = [...Object.keys(cases), ...Object.keys(malformed), 'offline'];

export class TypedClientScenario implements Scenario {
  name = 'typed-results-client';
  readonly source = { introducedIn: DRAFT_PROTOCOL_VERSION } as const;
  description = `SEP-3676 (draft-sep-3676). Discover all pages. Invoke every tool except report once, with no arguments. Treat calls as side-effecting.
  Continue pin with its requestState, then refresh discovery and explicitly invoke pin once more. Call report with an argument per name containing
  its native value, "rejected" for validation failures, or "tool-error" for execution errors. Use pinAgain for the second pin result.`;
  private server?: ReturnType<ReturnType<typeof express>['listen']>;
  private counts = new Map<string, number>();
  private pageOne = false;
  private discovered = false;
  private premature = false;
  private report?: Schema;
  private continued = 0;
  private refreshed = false;
  private network = false;

  // Negative envelope probes require a dedicated fixture. Reuse the same
  // stateless validation and mandatory field stamping as the shared mock.
  async start(_ctx: import('../../mock-server').ScenarioContext) {
    this.counts.clear();
    this.pageOne =
      this.discovered =
      this.premature =
      this.refreshed =
      this.network =
        false;
    this.continued = 0;
    this.report = undefined;
    const app = express();
    app.use(express.json());
    app.all('/forbidden', (_req, res) => {
      this.network = true;
      res.sendStatus(404);
    });
    let url = '';
    app.post('/mcp', (req, res) =>
      withTypedResults(async () => {
        validateWireMessage(DRAFT_PROTOCOL_VERSION, req.body, {
          origin: 'implementation',
          context: 'SEP-3676 diagnostic request'
        });
        const parsed = validateStatelessRequest(req, { tools: {} }, [
          TYPED_REVISION
        ]);
        if (parsed.kind !== 'route')
          return res.status(parsed.status).json(parsed.body);
        const { id, method, params } = parsed;
        const reply = (result: Schema, invalid = false) => {
          const message = {
            jsonrpc: '2.0',
            id,
            result: withRequiredDraftResultFields(method, result)
          };
          if (!invalid)
            validateWireMessage(DRAFT_PROTOCOL_VERSION, message, {
              origin: 'harness',
              context: 'SEP-3676 diagnostic reply',
              requestMethod: method
            });
          return res.json(message);
        };
        const bad = () =>
          res.json({
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'Unknown fixture' }
          });
        if (method === 'tools/list') {
          if (params.cursor === undefined) {
            this.pageOne = true;
            return reply({
              tools: [
                {
                  name: 'report',
                  inputSchema: { type: 'object' },
                  outputSchema: { type: 'null' }
                }
              ],
              nextCursor: 'cases'
            });
          }
          if (params.cursor !== 'cases' || !this.pageOne) return bad();
          this.discovered = true;
          if (this.continued === 1) this.refreshed = true;
          return reply({
            tools: names.map((name) => ({
              name,
              inputSchema: { type: 'object' },
              outputSchema:
                name === 'pin' && this.counts.has('pin')
                  ? string
                  : (cases[name]?.[0] ?? integer)
            }))
          });
        }
        if (method !== 'tools/call') return bad();
        const name = String(params.name);
        if (name === 'report') {
          this.report = (params.arguments ?? {}) as Schema;
          return reply(ok(null, { type: 'null' }));
        }
        if (!names.includes(name)) return bad();
        if (!this.discovered) this.premature = true;
        if (name === 'pin' && params.requestState === 'resume') {
          this.continued++;
          if (this.counts.get(name) !== 1) return bad();
          return reply(cases.pin[1]);
        }
        const count = (this.counts.get(name) ?? 0) + 1;
        this.counts.set(name, count);
        if (name === 'pin')
          return reply(
            count === 1
              ? { resultType: 'input_required', requestState: 'resume' }
              : ok('new', string)
          );
        if (name === 'offline')
          return reply(ok(0, { $ref: url + '/forbidden' }));
        if (Object.prototype.hasOwnProperty.call(malformed, name))
          return reply(malformed[name], true);
        return reply(cases[name][1]);
      })
    );
    this.server = app.listen(0, '127.0.0.1');
    await once(this.server, 'listening');
    const address = this.server.address();
    if (!address || typeof address === 'string')
      throw new Error('Missing fixture port');
    url = 'http://127.0.0.1:' + address.port;
    return { serverUrl: url + '/mcp' };
  }
  async stop() {
    if (this.server)
      await new Promise<void>((resolve, reject) =>
        this.server?.close((error) => (error ? reject(error) : resolve()))
      );
  }
  getChecks(): ConformanceCheck[] {
    const r = this.report ?? {};
    const rejected = (...keys: string[]) =>
      keys.every((key) => r[key] === 'rejected' && this.counts.has(key));
    const checks: [string, string, boolean][] = [
      [
        'fetch',
        'Fetch all discovery pages before invoking the tools',
        this.discovered &&
          !this.premature &&
          names.every((name) => this.counts.has(name))
      ],
      [
        'once',
        'Never replay a side effect after validation failure',
        names.every(
          (name) => this.counts.get(name) === (name === 'pin' ? 2 : 1)
        )
      ],
      [
        'pin',
        'Pin the original discovery schema across input rounds',
        this.continued === 1 && r.pin === 7
      ],
      [
        'refresh',
        'Use the new definition on a subsequent explicitly requested call',
        this.refreshed && r.pinAgain === 'new'
      ],
      [
        'value',
        'Resolve a pinned absolute fragment and return zero without metadata',
        r.valid === 0
      ],
      [
        'log',
        'Return the native multiline string without host metadata',
        r.log === log
      ],
      [
        'inline',
        'Accept identical inline schemas with an absolute ID and preserve false',
        r.inline === false
      ],
      [
        'dynamic',
        'Preserve null and empty arrays with a per-call schema',
        r.nothing === null && isDeepStrictEqual(r.dynamic, [])
      ],
      [
        'media',
        'Resolve all five identifiers and remove nested MCP metadata',
        isDeepStrictEqual(r.mixed, mixed) && rejected('badMedia')
      ],
      [
        'audience',
        'Reject audience on an envelope or block and preserve domain fields',
        rejected('envelopeAudience', 'audience') &&
          isDeepStrictEqual(r.domain, cases.domain[1].result)
      ],
      [
        'envelope',
        'Reject incomplete and malformed envelopes',
        rejected('missingValue', 'missingSchema', 'badSchema')
      ],
      [
        'version',
        'Reject legacy and mixed replies even when a typed value is present',
        rejected('legacy', 'both', 'structured')
      ],
      [
        'both',
        'Reject independent violations of either schema',
        rejected('advertised', 'runtime')
      ],
      [
        'isolation',
        'Reject references to another tool, a relative ID or a bare root',
        rejected('unresolved', 'relative', 'bare')
      ],
      [
        'offline',
        'Reject unresolved external references without fetching them',
        rejected('offline', 'inactive') && !this.network
      ],
      [
        'registry',
        'Reject attempted registry shadowing and conflicting IDs',
        rejected('shadow', 'conflict', 'nestedConflict')
      ],
      [
        'error',
        'Surface an execution error without validating against the success schema',
        r.failure === 'tool-error'
      ],
      [
        'bad-error',
        'Reject non-string error values and inexact error schemas',
        rejected('errorValue', 'errorSchema')
      ]
    ];
    return checks.map(([name, description, pass]) => {
      const id = 'sep-3676-client-' + name;
      const severity = name === 'refresh' ? 'WARNING' : 'FAILURE';
      if (!this.report)
        return untestableCheck(
          id,
          name,
          description,
          'Client did not call report',
          typedSpec,
          severity
        );
      return {
        id,
        name,
        description,
        status: pass ? 'SUCCESS' : severity,
        timestamp: new Date().toISOString(),
        errorMessage: pass ? undefined : description,
        specReferences: typedSpec
      };
    });
  }
}
