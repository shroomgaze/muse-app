// Small dependency-free JSON Schema validator covering the subset used by
// OpenAI tool parameters and response_format json_schema.

function matchesType(value, type) {
  if (type === "null") return value === null;
  if (type === "boolean") return typeof value === "boolean";
  if (type === "string") return typeof value === "string";
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  if (type === "integer") return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value);
  if (type === "array") return Array.isArray(value);
  if (type === "object") return value !== null && typeof value === "object" && !Array.isArray(value);
  return false;
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; }
}

export function validateSchema(schema, value, path = "$") {
  const errors = [];
  if (schema === true || schema === undefined || schema === null) return errors;
  if (schema === false) return [`${path}: no value is allowed`];
  if (typeof schema !== "object") return errors;

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => matchesType(value, t))) {
      errors.push(`${path}: expected ${types.join(" or ")}, got ${value === null ? "null" : Array.isArray(value) ? "array" : typeof value}`);
      return errors;
    }
  }
  if (schema.const !== undefined && !deepEqual(value, schema.const)) errors.push(`${path}: must equal ${JSON.stringify(schema.const)}`);
  if (Array.isArray(schema.enum) && !schema.enum.some((v) => deepEqual(value, v))) {
    errors.push(`${path}: must be one of ${schema.enum.map((v) => JSON.stringify(v)).join(", ")}`);
  }
  if (schema.anyOf) {
    if (!schema.anyOf.some((sub) => validateSchema(sub, value, path).length === 0)) errors.push(`${path}: must match at least one anyOf schema`);
  }
  if (schema.oneOf) {
    const matches = schema.oneOf.filter((sub) => validateSchema(sub, value, path).length === 0).length;
    if (matches !== 1) errors.push(`${path}: must match exactly one oneOf schema (matched ${matches})`);
  }
  if (schema.allOf) {
    for (const sub of schema.allOf) errors.push(...validateSchema(sub, value, path));
  }

  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${path}: shorter than minLength ${schema.minLength}`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(`${path}: longer than maxLength ${schema.maxLength}`);
    if (typeof schema.pattern === "string") {
      try { if (!new RegExp(schema.pattern).test(value)) errors.push(`${path}: does not match pattern ${schema.pattern}`); } catch { /* ignore invalid pattern */ }
    }
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${path}: below minimum ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${path}: above maximum ${schema.maximum}`);
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) errors.push(`${path}: must be greater than ${schema.exclusiveMinimum}`);
    if (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum) errors.push(`${path}: must be less than ${schema.exclusiveMaximum}`);
    if (schema.multipleOf !== undefined && schema.multipleOf > 0) {
      const ratio = value / schema.multipleOf;
      if (Math.abs(ratio - Math.round(ratio)) > 1e-9) errors.push(`${path}: must be a multiple of ${schema.multipleOf}`);
    }
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${path}: fewer than minItems ${schema.minItems}`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`${path}: more than maxItems ${schema.maxItems}`);
    if (schema.items !== undefined) {
      if (Array.isArray(schema.items)) {
        schema.items.forEach((sub, i) => { if (i < value.length) errors.push(...validateSchema(sub, value[i], `${path}[${i}]`)); });
      } else {
        value.forEach((item, i) => errors.push(...validateSchema(schema.items, item, `${path}[${i}]`)));
      }
    }
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) if (!(key in value)) errors.push(`${path}.${key}: is required`);
    }
    const props = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
    for (const [key, sub] of Object.entries(props)) {
      if (key in value) errors.push(...validateSchema(sub, value[key], `${path}.${key}`));
    }
    for (const key of Object.keys(value)) {
      if (key in props) continue;
      if (schema.additionalProperties === false) errors.push(`${path}.${key}: additional property is not allowed`);
      else if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
        errors.push(...validateSchema(schema.additionalProperties, value[key], `${path}.${key}`));
      }
    }
  }
  return errors;
}

/** Parse a JSON object/string from tool arguments. */
export function parseToolArguments(raw) {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return { ok: true, value: raw };
  if (typeof raw !== "string") return { ok: false, error: "arguments must be a JSON object string" };
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false, error: "arguments must decode to a JSON object" };
    return { ok: true, value };
  } catch (e) {
    return { ok: false, error: `arguments are not valid JSON: ${e.message}` };
  }
}
