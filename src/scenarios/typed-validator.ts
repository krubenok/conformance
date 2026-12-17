import { Ajv2020 } from 'ajv/dist/2020.js';
import { isDeepStrictEqual } from 'node:util';
import draft from '../spec-types/draft.schema.json';

type Schema = Record<string, unknown>;

function registry() {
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
    Annotations: {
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

// One registry per invocation. Never register a relative discovery ID as
// the base for another document, or load a schema over the network.
export function validateTypedValue(
  output: Schema,
  runtime: Schema,
  value: unknown
) {
  const ajv = registry();
  if (
    output.$async !== undefined ||
    runtime.$async !== undefined ||
    runtime.$ref === '#' ||
    output.$ref === '#'
  )
    throw new Error('Unsupported schema');
  const absolute = typeof output.$id === 'string' && URL.canParse(output.$id);
  if (absolute) ajv.addSchema(output);
  const advertised = ajv.compile(output);
  if (!advertised(value)) throw new Error('Value violates outputSchema');
  if (isDeepStrictEqual(output, runtime)) return advertised;
  const local = absolute ? ajv : registry();
  if (typeof runtime.$id === 'string') {
    if (runtime.$id === output.$id)
      throw new Error('Conflicting schema identifier');
    local.addSchema(runtime);
  }
  const validate = local.compile(runtime);
  if (!validate(value)) throw new Error('Value violates resultSchema');
  return validate;
}
