import { isObject } from '@shared/util';

/**
 * A run's JSON schema as OpenAI's structured outputs take it in strict mode, as
 * Codex's `--output-schema` asks for it: every object closed and every property
 * required. An optional property becomes one that may be null instead. A part
 * strict mode has no words for — an object open to any key, a value of any type,
 * a schema that refers to itself, or `allOf`, `not` and `if` — is asked for as
 * JSON text, its own schema in its description. A constraint strict mode does
 * not take, such as `minLength`, goes into the description: the step checks
 * what comes back against the original anyway. `restore` turns an answer in the
 * strict shape back into one in the original's.
 */

type Schema = Record<string, unknown>;

/** What `restore` undoes in a part of the answer. */
type Plan =
/** Taken as it is: of these types, or of any where it names none, as an enum may not. */
    | { kind: 'plain'; types: string[] | null }
    /** Asked for as JSON text. */
    | { kind: 'json' }
    | { kind: 'object'; properties: Record<string, { plan: Plan; optional: boolean }> }
    | { kind: 'array'; items: Plan }
    | { kind: 'anyOf'; branches: Plan[] };

export interface StrictSchema {
    /** The schema as strict mode takes it. */
    schema: Schema;

    /** An answer in that shape, back in the original's. */
    restore(value: unknown): unknown;
}

/** The formats strict mode knows. */
const FORMATS = new Set(['date-time', 'time', 'date', 'duration', 'email', 'hostname', 'ipv4', 'ipv6', 'uuid']);

/** What strict mode takes beside a type, for each type. */
const KEPT: Record<string, string[]> = {
    string: ['pattern', 'format'],
    number: ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf'],
    integer: ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf'],
    boolean: [],
    null: [],
};

/** Words for every schema: what it says, not what it constrains. */
const WORDS = ['title', 'description'];

/** Keywords strict mode cannot say, so a part using one is asked for as JSON text. */
const UNSAYABLE = ['allOf', 'not', 'if', 'then', 'else', 'dependentSchemas', 'dependentRequired', 'patternProperties', 'unevaluatedProperties', 'propertyNames'];

/** Keywords that only say what a schema is made of or named: none is a constraint to pass on in words. */
const STRUCTURE = new Set([
    'type', 'properties', 'required', 'additionalProperties', 'items', 'anyOf', 'oneOf', 'enum', 'const',
    '$ref', '$defs', 'definitions', '$schema', '$id', '$comment', 'title', 'description', 'default', 'examples',
]);

export function strictSchema(original: Schema): StrictSchema {
    const root = original;

    /** The schema a local `$ref` points to: `#/$defs/<name>` or `#/definitions/<name>`. */
    const resolve = (ref: string): unknown => {
        if (!ref.startsWith('#/')) return undefined;
        let at: unknown = root;
        for (const part of ref.slice(2).split('/')) {
            const key = decodeURIComponent(part).replace(/~1/g, '/').replace(/~0/g, '~');
            at = isObject(at) ? at[key] : undefined;
        }
        return at;
    };

    /** Its title and description, with `more` after the description. */
    const words = (node: Schema, more = ''): Schema => {
        const out: Schema = {};
        for (const key of WORDS) if (typeof node[key] === 'string') out[key] = node[key];
        const said = [typeof node.description === 'string' ? node.description : '', more].filter(Boolean).join(' ');
        if (said) out.description = said;
        return out;
    };

    const asJson = (node: unknown): { schema: Schema; plan: Plan } => ({
        schema: {
            type: 'string',
            description: [
                isObject(node) && typeof node.description === 'string' ? node.description : '',
                `Give this as JSON text: a value this JSON schema allows: ${JSON.stringify(node === true || node === undefined ? {} : node)}`,
            ].filter(Boolean).join(' '),
        },
        plan: {kind: 'json'},
    });

    /** The constraints of `node` strict mode does not take, in words, for its description. */
    const unsaid = (node: Schema, kept: string[]): string => {
        const left = Object.entries(node).filter(([key, value]) =>
            key === 'format' ? !(typeof value === 'string' && FORMATS.has(value)) : !STRUCTURE.has(key) && !kept.includes(key));
        return left.length > 0 ? `It must also meet ${JSON.stringify(Object.fromEntries(left))}.` : '';
    };

    /** `schema` as one that may also be null. */
    const nullable = (schema: Schema): Schema => {
        const branches = Array.isArray(schema.anyOf) ? schema.anyOf : null;
        if (branches && Object.keys(schema).every((k) => k === 'anyOf' || WORDS.includes(k))) {
            return {...schema, anyOf: [...branches, {type: 'null'}]};
        }
        return {anyOf: [schema, {type: 'null'}]};
    };

    function strict(input: unknown, refs: readonly string[]): { schema: Schema; plan: Plan } {
        if (!isObject(input)) return asJson(input);
        let node: Schema = input;

        if (typeof node.$ref === 'string') {
            const ref = node.$ref;
            const target = resolve(ref);
            // A schema that refers to itself has no end to write out.
            if (refs.includes(ref) || !isObject(target)) return asJson(isObject(target) ? target : node);
            const {$ref: _ref, ...beside} = node;
            return strict({...target, ...beside}, [...refs, ref]);
        }
        if (UNSAYABLE.some((key) => key in node)) return asJson(node);

        const anyOf = Array.isArray(node.anyOf) ? node.anyOf : Array.isArray(node.oneOf) ? node.oneOf : null;
        if (anyOf) {
            const branches = anyOf.map((b) => strict(b, refs));
            return {
                schema: {...words(node), anyOf: branches.map((b) => b.schema)},
                plan: {kind: 'anyOf', branches: branches.map((b) => b.plan)},
            };
        }

        // Several types, one of them an object or array, are one branch each.
        const types = Array.isArray(node.type) ? node.type.filter((t): t is string => typeof t === 'string') : null;
        if (types && types.length > 1 && types.some((t) => t === 'object' || t === 'array')) {
            const {type: _type, ...rest} = node;
            const {title: _title, description: _description, ...constraints} = rest;
            return strict({...words(node), anyOf: types.map((t) => ({...constraints, type: t}))}, refs);
        }
        if (types?.length === 1) node = {...node, type: types[0]};

        // Several plain types, such as a string or null, strict mode takes as they are.
        if (types && types.length > 1) {
            if (!types.every((t) => t in KEPT)) return asJson(node);
            const kept = [...new Set(types.flatMap((t) => KEPT[t] ?? []))];
            const schema: Schema = {...words(node, unsaid(node, kept)), type: types};
            for (const key of [...kept, 'enum', 'const']) {
                if (!(key in node)) continue;
                if (key === 'format' && !(typeof node.format === 'string' && FORMATS.has(node.format))) continue;
                schema[key] = node[key];
            }
            return {schema, plan: {kind: 'plain', types}};
        }

        const type =
            typeof node.type === 'string' ? node.type
                : isObject(node.properties) ? 'object'
                    : 'items' in node ? 'array'
                        : null;

        if (type === 'object') {
            const properties = isObject(node.properties) ? node.properties : {};
            const keys = Object.keys(properties);
            // An object open to any key, a map from one to a value, has no closed shape.
            if (keys.length === 0 && node.additionalProperties !== false) return asJson(node);
            const required = new Set(Array.isArray(node.required) ? node.required.filter((r) => typeof r === 'string') : []);
            const out: Schema = {};
            const plans: Record<string, { plan: Plan; optional: boolean }> = {};
            for (const key of keys) {
                const part = strict(properties[key], refs);
                const optional = !required.has(key);
                out[key] = optional ? nullable(part.schema) : part.schema;
                plans[key] = {plan: part.plan, optional};
            }
            return {
                schema: {
                    ...words(node, unsaid(node, [])),
                    type: 'object',
                    properties: out,
                    required: keys,
                    additionalProperties: false,
                },
                plan: {kind: 'object', properties: plans},
            };
        }

        if (type === 'array') {
            const items = strict(node.items, refs);
            const kept = ['minItems', 'maxItems'];
            const schema: Schema = {...words(node, unsaid(node, kept)), type: 'array', items: items.schema};
            for (const key of kept) if (typeof node[key] === 'number') schema[key] = node[key];
            return {schema, plan: {kind: 'array', items: items.plan}};
        }

        const kept = type ? KEPT[type] : undefined;
        if (type && !kept) return asJson(node);
        // No type: an enum or a const says it, or else anything goes.
        if (!type && !Array.isArray(node.enum) && !('const' in node)) return asJson(node);

        const schema: Schema = {...words(node, unsaid(node, kept ?? [])), ...(type ? {type: node.type} : {})};
        for (const key of [...(kept ?? []), 'enum', 'const']) {
            if (!(key in node)) continue;
            if (key === 'format' && !(typeof node.format === 'string' && FORMATS.has(node.format))) continue;
            schema[key] = node[key];
        }
        return {schema, plan: {kind: 'plain', types: type ? [type] : null}};
    }

    let made = strict(original, []);
    // Strict mode takes nothing but an object at the top.
    const wrapped = made.plan.kind !== 'object';
    if (wrapped) {
        made = {
            schema: {
                type: 'object',
                properties: {value: made.schema},
                required: ['value'],
                additionalProperties: false
            },
            plan: {kind: 'object', properties: {value: {plan: made.plan, optional: false}}},
        };
    }

    const isA = (type: string, value: unknown): boolean => {
        switch (type) {
            case 'null':
                return value === null;
            case 'integer':
                return Number.isInteger(value);
            default:
                return typeof value === type;
        }
    };

    const fits = (plan: Plan, value: unknown): boolean => {
        switch (plan.kind) {
            case 'json':
                return typeof value === 'string';
            case 'object':
                return isObject(value);
            case 'array':
                return Array.isArray(value);
            case 'anyOf':
                return plan.branches.some((b) => fits(b, value));
            case 'plain':
                return plan.types === null || plan.types.some((type) => isA(type, value));
        }
    };

    function undo(plan: Plan, value: unknown): unknown {
        switch (plan.kind) {
            case 'plain':
                return value;
            case 'json':
                if (typeof value !== 'string') return value;
                try {
                    return JSON.parse(value);
                } catch {
                    return value;
                }
            case 'array':
                return Array.isArray(value) ? value.map((v) => undo(plan.items, v)) : value;
            case 'anyOf': {
                const branch = plan.branches.find((b) => fits(b, value));
                return branch ? undo(branch, value) : value;
            }
            case 'object': {
                if (!isObject(value)) return value;
                const out: Record<string, unknown> = {...value};
                for (const [key, {plan: part, optional}] of Object.entries(plan.properties)) {
                    if (!(key in out)) continue;
                    if (optional && out[key] === null) delete out[key];
                    else out[key] = undo(part, out[key]);
                }
                return out;
            }
        }
    }

    const plan = made.plan;
    return {
        schema: made.schema,
        restore: (value) => {
            const back = undo(plan, value);
            return wrapped && isObject(back) ? back.value : back;
        },
    };
}
