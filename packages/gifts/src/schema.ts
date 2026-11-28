// A small JSON Schema (2020-12) validator for the subset the build pack's request schemas use. Any other keyword
// throws, so a schema change can never be silently ignored.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface JsonSchema {
  $schema?: string;
  title?: string;
  description?: string;
  type?: "object" | "string" | "integer" | "boolean";
  enum?: readonly unknown[];
  required?: readonly string[];
  additionalProperties?: boolean;
  properties?: Record<string, JsonSchema>;
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  format?: "date-time";
}

const KNOWN = new Set([
  "$schema",
  "title",
  "description",
  "type",
  "enum",
  "required",
  "additionalProperties",
  "properties",
  "pattern",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "format",
]);

const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function check(schema: JsonSchema, value: unknown, path: string, errors: string[]): void {
  for (const k of Object.keys(schema)) if (!KNOWN.has(k)) throw new Error(`unsupported schema keyword ${k}`);
  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${path} must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(", ")}`);
    return;
  }
  switch (schema.type) {
    case "object": {
      if (!isObject(value)) {
        errors.push(`${path} must be an object`);
        return;
      }
      const props = schema.properties ?? {};
      for (const r of schema.required ?? []) if (value[r] === undefined) errors.push(`${join2(path, r)} is required`);
      for (const [k, v] of Object.entries(value)) {
        if (v === undefined) continue;
        const sub = props[k];
        if (!sub) {
          if (schema.additionalProperties === false) errors.push(`${join2(path, k)} is not allowed`);
          continue;
        }
        check(sub, v, join2(path, k), errors);
      }
      return;
    }
    case "string": {
      if (typeof value !== "string") {
        errors.push(`${path} must be a string`);
        return;
      }
      const length = [...value].length;
      if (schema.minLength !== undefined && length < schema.minLength)
        errors.push(`${path} must be at least ${schema.minLength} characters`);
      if (schema.maxLength !== undefined && length > schema.maxLength)
        errors.push(`${path} must be at most ${schema.maxLength} characters`);
      if (schema.pattern !== undefined && !new RegExp(schema.pattern, "u").test(value))
        errors.push(`${path} does not match ${schema.pattern}`);
      if (schema.format === "date-time" && (!DATE_TIME.test(value) || Number.isNaN(Date.parse(value))))
        errors.push(`${path} must be a date-time`);
      return;
    }
    case "integer": {
      if (typeof value !== "number" || !Number.isSafeInteger(value)) {
        errors.push(`${path} must be an integer`);
        return;
      }
      if (schema.minimum !== undefined && value < schema.minimum)
        errors.push(`${path} must be at least ${schema.minimum}`);
      if (schema.maximum !== undefined && value > schema.maximum)
        errors.push(`${path} must be at most ${schema.maximum}`);
      return;
    }
    case "boolean":
      if (typeof value !== "boolean") errors.push(`${path} must be true or false`);
      return;
    case undefined:
      return;
  }
}

function join2(path: string, key: string): string {
  return path === "body" ? key : `${path}.${key}`;
}

/** Returns every problem with `value` (empty when it is valid). Throws on a schema keyword it does not support. */
export function validate(schema: JsonSchema, value: unknown): string[] {
  const errors: string[] = [];
  check(schema, value, "body", errors);
  return errors;
}

function load(name: string): JsonSchema {
  return JSON.parse(readFileSync(join(import.meta.dirname, "..", "schemas", `${name}.schema.json`), "utf8"));
}

export const GIFT_DRAFT_SCHEMA = load("gift-draft");
export const ELIGIBILITY_REQUEST_SCHEMA = load("eligibility-request");
export const ELIGIBILITY_RESULT_SCHEMA = load("eligibility-result");
