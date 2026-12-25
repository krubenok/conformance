import { Ajv2020 } from 'ajv/dist/2020.js';
import { isDeepStrictEqual } from 'node:util';
import draft from '../spec-types/draft.schema.json';

type Schema = Record<string, unknown>;
export const typedSpec = [
  {
    id: 'SEP-3676',
    url: 'https://github.com/krubenok/modelcontextprotocol/blob/sep/unified-typed-tool-results/seps/3676-unified-typed-tool-results.md#specification'
  }
];
export const ref = (name: string) => ({ $ref: 'urn:mcp:' + name });
export const mixed = [
  'string',
  { type: 'audio', mimeType: 'audio/wav', data: 'YQ==' },
  { type: 'image', mimeType: 'image/png', data: 'YQ==' },
  { type: 'resource_link', name: 'a', uri: 'file:///a' },
  { type: 'resource', resource: { uri: 'file:///b', text: 'b' } },
  { type: 'text', text: 'text' }
] as const;

function registry(input = false) {
  const ajv = new Ajv2020({
    strict: false,
    ownProperties: true,
    validateFormats: false,
    addUsedSchema: false
  });
  // Scope the restriction to the typed result registry.
  const annotations = draft.$defs.Annotations;
  const $defs = {
    ...draft.$defs,
    Annotations: input
      ? annotations
      : {
          ...annotations,
          properties: { ...annotations.properties, audience: false }
        }
  };
  const definitions = {
    image: 'ImageContent',
    audio: 'AudioContent',
    'resource-link': 'ResourceLink',
    'embedded-resource': 'EmbeddedResource'
  };
  const ref = (name: string) => ({ $ref: '#/$defs/' + name });
  for (const [key, name] of Object.entries(definitions)) {
    ajv.addSchema({ $defs, ...ref(name) }, 'urn:mcp:' + key);
  }
  ajv.addSchema(
    {
      $defs,
      anyOf: [
        { type: 'string' },
        ref('TextContent'),
        ...Object.values(definitions).map(ref)
      ]
    },
    'urn:mcp:content-block'
  );
  return ajv;
}

// Inspect only schema positions so an example record with a domain $id
// cannot create a JSON Schema resource.
function inspect(
  ajv: Ajv2020,
  document: Schema,
  pinned = new Map<string, Schema>()
) {
  const bindings = new Map<string, Schema>();
  const targets = new Set<string>();
  function visit(value: unknown, depth = 0, base = '') {
    if (depth > 64) throw new Error('Schema depth limit');
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const doc = value as Schema;
    if (
      doc.$async !== undefined ||
      (doc.$schema !== undefined &&
        doc.$schema !== 'https://json-schema.org/draft/2020-12/schema' &&
        doc.$schema !== 'https://json-schema.org/draft/2020-12/schema#')
    )
      throw new Error('Unsupported dialect');
    if (
      typeof doc.$id === 'string' &&
      /^urn:mcp:(image|audio|resource-link|embedded-resource|content-block)#?$/i.test(
        doc.$id
      )
    )
      throw new Error('Conflicting built-in');
    if (typeof doc.$id === 'string') {
      base = ajv.opts.uriResolver.resolve(base, doc.$id).replace(/#$/, '');
      const other = pinned.get(base);
      if (bindings.has(base) || (other && !isDeepStrictEqual(doc, other)))
        throw new Error('Conflicting schema identifier');
      bindings.set(base, doc);
    }
    if (typeof doc.$ref === 'string')
      targets.add(ajv.opts.uriResolver.resolve(base, doc.$ref));
    for (const [key, child] of Object.entries(doc)) {
      if (
        [
          'properties',
          'patternProperties',
          'dependentSchemas',
          '$defs',
          'definitions',
          'oneOf',
          'anyOf',
          'allOf',
          'prefixItems'
        ].includes(key)
      ) {
        if (child && typeof child === 'object')
          for (const sub of Object.values(child)) visit(sub, depth + 1, base);
      } else if (
        [
          'items',
          'not',
          'if',
          'then',
          'else',
          'additionalProperties',
          'unevaluatedProperties',
          'unevaluatedItems',
          'contains',
          'propertyNames',
          'contentSchema'
        ].includes(key)
      )
        visit(child, depth + 1, base);
    }
  }

  if (
    document.$ref === '#' ||
    document.$ref === '' ||
    (document.$id !== undefined && document.$id === document.$ref)
  )
    throw new Error('Bare root reference');
  visit(document);
  ajv.addSchema(document);
  const validate = ajv.compile(document);
  // Compilation alone omits inactive definitions, which may still be referenced by a later result.
  for (const target of targets)
    if (!ajv.getSchema(target)) throw new Error('Unresolved reference');
  return { validate, bindings };
}

export function validateDefinition(definition: Schema, input = false) {
  if (input && definition.type !== 'object')
    throw new Error('Expected object input');
  return inspect(registry(input), definition).validate;
}

// Only an absolute discovery ID is a base for another document. The
// identifier conflict check also covers nested IDs in unnamed documents.
export function validateTypedValue(
  output: Schema,
  runtime: Schema,
  value: unknown
) {
  const ajv = registry();
  const advertised = inspect(ajv, output);
  if (!advertised.validate(value))
    throw new Error('Value violates outputSchema');
  if (isDeepStrictEqual(output, runtime)) return advertised.validate;
  const absolute = typeof output.$id === 'string' && URL.canParse(output.$id);
  const { validate } = inspect(
    absolute ? ajv : registry(),
    runtime,
    advertised.bindings
  );
  if (!validate(value)) throw new Error('Value violates resultSchema');
  return validate;
}
