import { readFileSync } from "node:fs";
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import addFormatsModule from "ajv-formats";
import { parse } from "yaml";
import { repoRoot } from "./config.js";

/* Validates API responses against spec/openapi.yaml (exit criterion 2). */

interface ResponseSpec {
  $ref?: string;
  headers?: Record<string, { $ref?: string; schema?: { const?: string } }>;
  content?: Record<string, { schema: unknown }>;
}
interface Operation {
  responses: Record<string, ResponseSpec>;
}
interface Spec {
  paths: Record<string, Record<string, Operation>>;
  components: {
    responses: Record<string, ResponseSpec>;
    schemas: Record<string, unknown>;
  };
}

const spec = parse(
  readFileSync(`${repoRoot}spec/openapi.yaml`, "utf8"),
) as Spec;
const addFormats = addFormatsModule as unknown as (ajv: Ajv2020) => Ajv2020;
const ajv = addFormats(new Ajv2020({ strict: false, allErrors: true }));
ajv.addSchema({ $id: "openapi", components: spec.components }, "openapi");
const validators = new Map<string, ValidateFunction>();

function validatorFor(schema: unknown): ValidateFunction {
  const key = JSON.stringify(schema);
  let v = validators.get(key);
  if (!v) {
    const rewritten = JSON.parse(
      key.replaceAll('"#/components/', '"openapi#/components/'),
    ) as object;
    v = ajv.compile(rewritten);
    validators.set(key, v);
  }
  return v;
}

const templates = Object.keys(spec.paths).map((template) => ({
  template,
  pattern: new RegExp(`^${template.replace(/\{[^}]+\}/g, "[^/]+")}$`),
}));

const resolve = (r: ResponseSpec): ResponseSpec =>
  r.$ref ? spec.components.responses[r.$ref.split("/").pop()!]! : r;

/**
 * Throws when `res` does not match the operation for `method path` (path
 * relative to /v1): an undocumented status, a missing documented header, or
 * a body that breaks the schema. Requests to undocumented routes must answer
 * with the Error schema.
 */
export function validateResponse(
  method: string,
  path: string,
  status: number,
  headers: Headers,
  body: unknown,
): void {
  const pathname = path.split("?")[0]!;
  const match = templates.find((t) => t.pattern.test(pathname));
  const operation = match
    ? spec.paths[match.template]![method.toLowerCase()]
    : undefined;
  const where = `${method} ${pathname} → ${status}`;

  let response: ResponseSpec;
  if (!operation) {
    if (status < 400)
      throw new Error(`${where}: no such operation in spec/openapi.yaml`);
    response = resolve({ $ref: "#/components/responses/Error" });
  } else {
    const found =
      operation.responses[String(status)] ?? operation.responses.default;
    if (!found) throw new Error(`${where}: status not documented`);
    response = resolve(found);
  }

  for (const [name, header] of Object.entries(response.headers ?? {})) {
    const value = headers.get(name);
    if (value === null) throw new Error(`${where}: missing header ${name}`);
    if (header.schema?.const !== undefined && value !== header.schema.const) {
      throw new Error(
        `${where}: header ${name} is "${value}", expected "${header.schema.const}"`,
      );
    }
  }

  const content = response.content?.["application/json"];
  if (!content) {
    if (body !== undefined && body !== null)
      throw new Error(`${where}: a body was sent where none is documented`);
    return;
  }
  if (!(headers.get("content-type") ?? "").startsWith("application/json")) {
    throw new Error(`${where}: Content-Type is ${headers.get("content-type")}`);
  }
  const validate = validatorFor(content.schema);
  if (!validate(body)) {
    throw new Error(
      `${where}: body does not match the schema: ${ajv.errorsText(validate.errors)}\n${JSON.stringify(body).slice(0, 500)}`,
    );
  }
}
