import { withTypedResults } from '../../validation/wire-schema';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { JsonRpcError, type RunContext } from '../../connection';
import {
  type ClientScenario,
  type ConformanceCheck,
  DRAFT_PROTOCOL_VERSION
} from '../../types';

type ObjectValue = Record<string, unknown>;
function object(value: unknown): value is ObjectValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export class TypedResultsScenario implements ClientScenario {
  name = 'typed-results';
  readonly source = { introducedIn: DRAFT_PROTOCOL_VERSION } as const;
  description = `SEP-0000 unified typed results. Advertise typed_lookup (integer or null, returns zero, rejects fail:true),
  typed_notify (returns null), and typed_query (dynamic, returns an empty integer array).
  Include outputSchema on each and a runtime schema on every terminal result.`;

  async run(ctx: RunContext): Promise<ConformanceCheck[]> {
    return withTypedResults(() => this.exercise(ctx));
  }

  private async exercise(ctx: RunContext): Promise<ConformanceCheck[]> {
    const conn = await ctx.connect();
    const checks: ConformanceCheck[] = [];
    async function check(
      slug: string,
      description: string,
      test: () => Promise<boolean>
    ) {
      let success = false;
      let reason = description;
      try {
        success = await test();
      } catch (error) {
        reason = String(error);
      }
      checks.push({
        id: 'sep-0000-' + slug,
        name: slug,
        description,
        status: success ? 'SUCCESS' : 'FAILURE',
        timestamp: new Date().toISOString(),
        errorMessage: success ? undefined : reason
      });
    }
    try {
      const schemas = new Map<string, ObjectValue>();
      const cases = [
        ['typed_lookup', 0],
        ['typed_notify', null],
        ['typed_query', []]
      ] as const;
      await check(
        'discovery',
        'Each fixture advertises an output schema',
        async () => {
          let cursor: string | undefined;
          const seen = new Set<string>();
          do {
            const page: { tools: ObjectValue[]; nextCursor?: string } =
              await conn.request('tools/list', cursor ? { cursor } : {});
            for (const tool of page.tools)
              if (typeof tool.name === 'string' && object(tool.outputSchema))
                schemas.set(tool.name, tool.outputSchema);
            cursor = page.nextCursor;
            if (cursor && seen.has(cursor)) return false;
            if (cursor) seen.add(cursor);
          } while (cursor && !cases.every(([name]) => schemas.has(name)));
          return cases.every(([name]) => schemas.has(name));
        }
      );
      const call = (name: string, args: ObjectValue = {}) =>
        conn.request<ObjectValue>('tools/call', { name, arguments: args });
      const terminal = (wire: ObjectValue) =>
        'result' in wire &&
        object(wire.resultSchema) &&
        !('content' in wire || 'structuredContent' in wire) &&
        (wire.resultType === undefined || wire.resultType === 'complete');
      for (const [name, expected] of cases) {
        await check(
          name.slice(6),
          name + ' returns the expected value matching both schemas',
          async () => {
            const wire = await call(name);
            const output = schemas.get(name);
            if (
              !output ||
              !terminal(wire) ||
              (wire.isError !== undefined && wire.isError !== false) ||
              JSON.stringify(wire.result) !== JSON.stringify(expected)
            )
              return false;
            const ajv = new Ajv2020({ strict: false });
            const runtime = wire.resultSchema as ObjectValue;
            if (!ajv.validate(output, wire.result) || runtime.$ref === '#')
              return false;
            const validate =
              JSON.stringify(output) === JSON.stringify(runtime)
                ? ajv.compile(output)
                : ajv.compile(runtime);
            if ('$async' in validate || !validate(wire.result)) return false;
            if (name === 'typed_lookup')
              return !validate(null) && !validate('zero');
            if (name === 'typed_query')
              return validate([1]) && !validate(['wrong']);
            return !validate(0);
          }
        );
      }
      await check(
        'execution-error',
        'Tool rejection returns only a string error with a string schema',
        async () => {
          const wire = await call('typed_lookup', { fail: true });
          return (
            terminal(wire) &&
            wire.isError === true &&
            typeof wire.result === 'string' &&
            object(wire.resultSchema) &&
            wire.resultSchema.type === 'string' &&
            Object.keys(wire.resultSchema).length === 1
          );
        }
      );
      await check(
        'unknown',
        'Unknown tool returns JSON-RPC -32602',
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
