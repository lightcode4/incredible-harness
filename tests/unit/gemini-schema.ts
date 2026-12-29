import { strict as assert } from "node:assert";
import { sanitizeGeminiSchema } from "../../src/agent/providers/gemini.ts";

const FORBIDDEN_KEYS = new Set([
  "$schema",
  "$id",
  "$ref",
  "$defs",
  "definitions",
  "additionalProperties",
  "const",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "propertyNames",
  "uniqueItems",
  "if",
  "then",
  "else",
  "oneOf",
  "allOf",
]);

function assertNoForbidden(node: unknown, path = "$"): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    node.forEach((item, idx) => assertNoForbidden(item, `${path}[${idx}]`));
    return;
  }
  const obj = node as Record<string, unknown>;
  for (const [k, v] of Object.entries(obj)) {
    assert.ok(!FORBIDDEN_KEYS.has(k), `Forbidden Gemini schema key "${k}" found at ${path}`);
    if (k === "type") {
      assert.equal(typeof v, "string", `type must be a string (not array) at ${path}`);
    }
    if (k === "items") {
      assert.ok(!Array.isArray(v), `items must be a single schema object (not tuple array) at ${path}`);
    }
    assertNoForbidden(v, `${path}.${k}`);
  }
}

// 1. Zod-to-JSON-Schema MCP tool with every keyword from the Gemini 400 error
const mcpSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  additionalProperties: false,
  $defs: {
    Filter: {
      type: "object",
      additionalProperties: false,
      properties: {
        limit: { type: "number", exclusiveMinimum: 0 },
      },
    },
  },
  properties: {
    actions: {
      type: "array",
      uniqueItems: true,
      items: {
        anyOf: [
          {
            type: "object",
            additionalProperties: false,
            properties: {
              kind: { const: "click" },
              target: { type: ["string", "null"] },
            },
            required: ["kind"],
          },
          {
            type: "object",
            additionalProperties: false,
            properties: {
              kind: { const: "wait" },
              ms: { type: "integer", exclusiveMinimum: 0 },
            },
            required: ["kind", "ms"],
          },
        ],
      },
    },
    tupleField: {
      type: "array",
      items: [{ type: "string" }, { type: "number" }],
    },
    nullableArrayItems: {
      type: "array",
      items: { type: ["string", "null"] },
    },
    metadata: {
      type: "object",
      propertyNames: { pattern: "^[a-z]+$" },
      additionalProperties: { type: "string" },
    },
    mode: {
      anyOf: [{ type: "string" }, { const: "auto" }, { const: "manual" }],
    },
    filter: { $ref: "#/$defs/Filter" },
    conditional: {
      type: "object",
      properties: { a: { type: "string" } },
      if: { properties: { a: { const: "x" } } },
      then: { required: ["a"] },
      else: { additionalProperties: false },
    },
  },
  required: ["actions", "nonExistentKey"],
};

const clean = sanitizeGeminiSchema(mcpSchema);
assertNoForbidden(clean);

assert.equal(clean.type, "object");
assert.deepEqual(clean.required, ["actions"]);

const props = clean.properties as Record<string, Record<string, unknown>>;
assert.equal(props.tupleField!.type, "array");
assert.deepEqual(props.tupleField!.items, { type: "string" });
assert.deepEqual(props.nullableArrayItems!.items, { type: "string", nullable: true });
assert.deepEqual(props.filter, { type: "object", properties: { limit: { type: "number" } } });

const actionsItems = props.actions!.items as { anyOf: Array<Record<string, unknown>> };
assert.equal(actionsItems.anyOf.length, 2);
const firstBranchProps = actionsItems.anyOf[0]!.properties as Record<string, Record<string, unknown>>;
assert.deepEqual(firstBranchProps.kind, { type: "string", enum: ["click"] });
assert.deepEqual(firstBranchProps.target, { type: "string", nullable: true });

console.log("gemini-schema unit tests passed");
