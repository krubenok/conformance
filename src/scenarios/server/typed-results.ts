import { isDeepStrictEqual } from 'node:util';
import { JsonRpcError, type RunContext } from '../../connection';
import {
  type ClientScenario,
  type ConformanceCheck,
  DRAFT_PROTOCOL_VERSION
} from '../../types';
import { TYPED_REVISION, withTypedResults } from '../../validation/wire-schema';
import {
  mixed,
  ref,
  typedSpec,
  validateDefinition,
  validateTypedValue
} from '../typed-validator';
import { untestableCheck } from '../untestable';

type Dict = Record<string, unknown>;
function object(value: unknown): value is Dict {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function terminal(wire: Dict) {
  return (
    wire.resultType === 'complete' &&
    'result' in wire &&
    object(wire.resultSchema) &&
    !('content' in wire || 'structuredContent' in wire) &&
    !(object(wire.annotations) && 'audience' in wire.annotations)
  );
}
function fixed(output: Dict, runtime: Dict) {
  return (
    isDeepStrictEqual(output, runtime) ||
    (typeof output.$id === 'string' &&
      URL.canParse(output.$id) &&
      runtime.$ref === output.$id)
  );
}

export class TypedResultsScenario implements ClientScenario {
  name = 'typed-results';
  readonly source = { introducedIn: DRAFT_PROTOCOL_VERSION } as const;
  description = `SEP-3676 (draft-sep-3676). Provide typed_lookup (integer or null, returns zero, rejects fail:true and non-boolean fail),
  typed_log (returns 'Build failed.\\nMissing file: main.ts' with a real newline), typed_notify (null), typed_query (dynamic, returns []),
  typed_record (object with enabled:false and audience:"developers"), typed_pause (requestState then 42), typed_mixed (echo items, an array of urn:mcp:content-block),
  and typed_media (echo an image via urn:mcp:image retaining priority and dropping audience). Include outputSchema for each tool.`;

  async run(ctx: RunContext): Promise<ConformanceCheck[]> {
    return withTypedResults(() => this.exercise(ctx));
  }
  private async exercise(ctx: RunContext): Promise<ConformanceCheck[]> {
    const conn = await ctx.connect();
    const checks: ConformanceCheck[] = [];
    const schemas = new Map<string, Dict>();
    const inputs = new Map<string, Dict>();
    async function check(
      name: string,
      description: string,
      test: () => Promise<boolean>,
      tool?: string,
      severity: 'WARNING' | 'FAILURE' = 'FAILURE'
    ) {
      const id = 'sep-3676-' + name;
      if (tool && !schemas.has(tool)) {
        checks.push(
          untestableCheck(
            id,
            name,
            description,
            'Missing definition for ' + tool,
            typedSpec,
            severity
          )
        );
        return;
      }
      let success = false;
      let reason = description;
      try {
        success = await test();
      } catch (error) {
        reason = String(error);
      }
      checks.push({
        id,
        name,
        description,
        status: success ? 'SUCCESS' : severity,
        timestamp: new Date().toISOString(),
        errorMessage: success ? undefined : reason,
        specReferences: typedSpec
      });
    }
    const image = {
      type: 'image',
      annotations: { priority: 0.5 },
      mimeType: 'image/png',
      data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    };
    const cases: [string, unknown, Dict?][] = [
      ['typed_lookup', 0],
      ['typed_notify', null],
      ['typed_log', 'Build failed.\nMissing file: main.ts'],
      ['typed_query', []],
      [
        'typed_media',
        image,
        {
          image: {
            ...image,
            annotations: { priority: 0.5, audience: ['user'] }
          }
        }
      ],
      ['typed_record', { enabled: false, audience: 'developers' }],
      ['typed_mixed', mixed, { items: mixed }]
    ];
    const call = (name: string, args: Dict = {}, extra: Dict = {}) =>
      conn.request<Dict>('tools/call', { name, arguments: args, ...extra });
    const success = (name: string, wire: Dict, expected: unknown) => {
      const output = schemas.get(name);
      if (
        !output ||
        !terminal(wire) ||
        (wire.isError !== undefined && wire.isError !== false) ||
        !isDeepStrictEqual(wire.result, expected)
      )
        throw new Error('Missing or invalid terminal result for ' + name);
      const runtime = wire.resultSchema as Dict;
      const validate = validateTypedValue(output, runtime, wire.result);
      return { output, runtime, validate };
    };
    try {
      await check(
        'revision',
        'Advertise the experimental revision for typed requests',
        async () => {
          const discovered = await conn.discover();
          return (
            Array.isArray(discovered.supportedVersions) &&
            discovered.supportedVersions.includes(TYPED_REVISION)
          );
        }
      );
      await check(
        'discovery',
        'Advertise object-valued output schemas on every discovery page',
        async () => {
          let cursor: string | undefined;
          const seen = new Set<string>();
          let valid = true;
          do {
            const page: { tools: Dict[]; nextCursor?: string } =
              await conn.request(
                'tools/list',
                cursor === undefined ? {} : { cursor }
              );
            for (const tool of page.tools) {
              if (
                typeof tool.name !== 'string' ||
                !object(tool.outputSchema) ||
                !object(tool.inputSchema) ||
                tool.inputSchema.type !== 'object' ||
                schemas.has(tool.name)
              ) {
                valid = false;
                continue;
              }
              schemas.set(tool.name, tool.outputSchema);
              inputs.set(tool.name, tool.inputSchema);
            }
            cursor = page.nextCursor;
            if (cursor !== undefined) {
              if (seen.has(cursor) || seen.size >= 64) return false;
              seen.add(cursor);
            }
          } while (cursor !== undefined);
          return (
            valid &&
            cases.every(([name]) => schemas.has(name)) &&
            schemas.has('typed_pause')
          );
        }
      );
      await check(
        'dialect',
        'Accept JSON Schema 2020-12, including offline built-ins, in input and output positions',
        async () => {
          for (const [name, schema] of schemas) {
            validateDefinition(schema);
            validateDefinition(inputs.get(name)!, true);
          }
          return schemas.size > 0;
        }
      );
      let narrowed = false;
      for (const [name, expected, args] of cases) {
        await check(
          name.slice(6),
          name +
            ' returns the expected native value validating against both schemas',
          async () => {
            const { output, runtime, validate } = success(
              name,
              await call(name, args),
              expected
            );
            if (name === 'typed_lookup') {
              narrowed = !validate(null) && !validate('zero');
              const advertised = validateDefinition(output);
              return advertised(null) && !advertised('zero');
            }
            if (name === 'typed_query') return true; // The per-call refinement is optional.
            if (name === 'typed_mixed')
              return (
                !validate([{ type: 'image' }]) &&
                isDeepStrictEqual(output.items, ref('content-block'))
              );
            if (name === 'typed_media')
              return (
                output.$ref === 'urn:mcp:image' &&
                fixed(output, runtime) &&
                !validate({ type: 'image' })
              );
            return fixed(output, runtime) && !validate(0);
          },
          name
        );
      }
      await check(
        'narrow',
        'Narrow the unambiguous integer branch of the fixture union',
        async () => narrowed,
        'typed_lookup',
        'WARNING'
      );
      await check(
        'empty',
        'Accept an empty content array with a matching runtime schema',
        async () => {
          success('typed_mixed', await call('typed_mixed', { items: [] }), []);
          return true;
        },
        'typed_mixed'
      );
      await check(
        'pause',
        'Apply terminal requirements only after input is supplied',
        async () => {
          const first = await call('typed_pause');
          if (
            first.resultType !== 'input_required' ||
            typeof first.requestState !== 'string' ||
            [
              'result',
              'resultSchema',
              'content',
              'structuredContent',
              'isError'
            ].some((key) => key in first)
          )
            return false;
          const final = await call(
            'typed_pause',
            {},
            { requestState: first.requestState }
          );
          success('typed_pause', final, 42);
          return true;
        },
        'typed_pause'
      );
      for (const [slug, tool, args] of [
        ['execution-error', 'typed_lookup', { fail: true }],
        ['argument-error', 'typed_lookup', { fail: 'not a boolean' }],
        ['input-media', 'typed_media', { image: { type: 'image' } }],
        ['input-mixed', 'typed_mixed', { items: [{ type: 'resource_link' }] }]
      ] as const) {
        await check(
          slug,
          'Return a string error with exactly the string schema for ' + slug,
          async () => {
            const wire = await call(tool, args);
            return (
              terminal(wire) &&
              wire.isError === true &&
              typeof wire.result === 'string' &&
              isDeepStrictEqual(wire.resultSchema, { type: 'string' })
            );
          },
          tool
        );
      }
      await check(
        'unknown',
        'Unknown tools return JSON-RPC -32602',
        async () => {
          try {
            await call('typed_absent');
            return false;
          } catch (error) {
            return error instanceof JsonRpcError && error.code === -32602;
          }
        }
      );
      return checks;
    } finally {
      await conn.close();
    }
  }
}
