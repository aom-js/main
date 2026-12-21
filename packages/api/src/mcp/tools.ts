import { Readable } from "node:stream";
import { compilePath, OpenApi, type AomRoute, type RoutePreset, type Router } from "@aom-js/router";

//
import { messages } from "../constants";
import { MCP_POINT_MARKER, type McpMark, type McpSettings } from "../decorators/mcp";
import {
  NotFoundResponse,
  ServerErrorResponse,
  WrongDataResponse,
  type ErrorIssue,
} from "../responses";
import { logFailure, toErrorResponse } from "../server/answer";
import { invoke, type InvokeCall } from "../server/invoke";
import { isObject } from "./protocol";

/** A JSON Schema 2020-12 object; keywords the package itself reads are typed. */
export declare interface McpSchema {
  type?: string | string[];
  description?: string;
  properties?: Schemas;
  required?: string[];
  additionalProperties?: unknown;
  items?: McpSchema;
  anyOf?: McpSchema[];
  default?: unknown;
  $ref?: string;
  $defs?: Schemas;
  [keyword: string]: unknown;
}

/** A tool as clients see it, plus `settings` and `route` for the application. */
export declare interface McpTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: McpSchema;
  outputSchema?: McpSchema;
  settings: McpSettings;
  /** The marked route; absent for the application's own tools. */
  route?: AomRoute;
}

/** On whose behalf tools are called. The application extends it with whatever its own code needs. */
export declare interface McpCaller {
  /** Ready instances for the state of the called route, see `RoutePreset`. */
  preset?: RoutePreset;
  /** Headers the called route gets; headers of the MCP request itself are not passed on. */
  headers?: InvokeCall["headers"];
}

/** A tool that is not a route: the application executes it itself. */
export declare interface McpOwnTool<C extends McpCaller = McpCaller> {
  name: string;
  title?: string;
  description?: string;
  /** `type: "object"`; only names of its `properties` are let through (unless `additionalProperties`), values are up to `call`. */
  inputSchema: McpSchema;
  outputSchema?: McpSchema;
  settings?: McpSettings;
  /** The result goes to the model as is; a thrown error — as with a route, by its status and code. */
  call(args: Record<string, unknown>, caller: C): unknown;
}

/** One module whose marked routes become tools. */
export declare interface McpSource {
  router: Router;
  /** The document `router` was built with: schemas are taken from it. */
  docs: OpenApi;
  /** Put before default names (`orders__` → `orders__Orders_List`): classes of two modules may share a name. */
  prefix?: string;
  /** Which `\@MCPPoint({ toolGroup })` routes to take; without it — only those without a group. */
  toolGroup?: string;
}

/** Outcome of a tool call — `result` of `tools/call`. */
export declare interface McpResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: unknown;
  isError?: true;
}

declare type Arguments = Record<string, unknown>;
declare type Place = { from: "params" | "query" | "body"; key: string; schema?: McpSchema };
declare type Run<C> = (args: Arguments, caller: C) => Promise<McpResult>;
declare type Schemas = Record<string, McpSchema>;
declare type Content = Record<string, { schema?: McpSchema }>;
declare type Parameter = {
  name: string;
  in: string;
  description?: string;
  required?: boolean;
  schema: McpSchema;
};
// an operation after `plain`: what the generator writes, without references to other parts
declare type Operation = {
  summary?: string;
  description?: string;
  parameters: Parameter[];
  requestBody?: { content: Content };
  responses: Record<string, { content?: Content }>;
};

const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

/**
 * Tools for language models: every route marked with `\@MCPPoint` plus the application's own ones. Input
 * and output schemas come from the route's OpenAPI operation, so there is no second description.
 *
 * Arguments of a tool are one flat object: path parameters, query string and fields of the JSON
 * body. Header and cookie parameters are not arguments — they come from {@link McpCaller}.
 *
 * Everything that can't work fails here, at start: a bad or repeated name, one name in two places
 * of the request, a body that is not a JSON object, a response that is a file or a stream.
 *
 * @example
 * ```ts
 * import { McpTools } from "@aom-js/api";
 *
 * const tools = new McpTools([{ router, docs }]);
 * const result = await tools.call("Orders_Get", { orderId: 7 }, { preset: [[CurrentUser, user]] });
 * // { content: [{ type: "text", text: "{...}" }], structuredContent: {...} }
 * ```
 */
export class McpTools<C extends McpCaller = McpCaller> {
  /** In the order of `sources` and their routes, the application's own tools last. */
  readonly list: readonly McpTool[];

  private readonly tools = new Map<string, { tool: McpTool; run: Run<C> }>();

  constructor(sources: McpSource[], own: McpOwnTool<C>[] = []) {
    sources.forEach((source) => {
      const schemas = plain(source.docs.schemas) as Schemas;
      source.router.routes
        .filter((route) => {
          const mark = route.markers[MCP_POINT_MARKER] as McpMark | undefined;
          // a mark written by hand may have no `group`: it is a tool without one, as before groups
          return mark && (mark.group ?? null) === (source.toolGroup ?? null);
        })
        .forEach((route) => this.addRoute(route, source, schemas));
    });
    own.forEach((tool) => this.addOwn(tool));
    this.list = [...this.tools.values()].map(({ tool }) => tool);
  }

  /** The tool by name; `undefined` when there is none. */
  get(name: string): McpTool | undefined {
    return this.tools.get(name)?.tool;
  }

  /**
   * Calls a tool the way `tools/call` does. Whether `caller` may see the tool is not checked here:
   * `BaseMcpController` does it, other code has to do it itself.
   *
   * Any refusal of the tool is a result with `isError` and `{ message, status, data }` as text, so
   * that the model can correct itself; texts are message codes, untranslated.
   *
   * @throws {NotFoundResponse} when there is no such tool
   */
  async call(name: string, args: Arguments, caller: C): Promise<McpResult> {
    const found = this.tools.get(name);
    if (!found) throw new NotFoundResponse(messages.ERROR_NOT_FOUND);
    try {
      return await found.run(args, caller);
    } catch (err) {
      const answer = toErrorResponse(err);
      logFailure("MCP tool error:", err, answer.status);
      return { content: text(JSON.stringify(answer)), isError: true };
    }
  }

  private add(tool: McpTool, run: Run<C>) {
    const { name } = tool;
    if (!TOOL_NAME.test(name)) throw new Error(`McpTools: "${name}" does not match ${TOOL_NAME}`);
    if (this.tools.has(name)) throw new Error(`McpTools: "${name}" is the name of two tools`);
    this.tools.set(name, { tool, run });
  }

  private addOwn({ call, settings = {}, ...own }: McpOwnTool<C>) {
    const { type, properties = {}, additionalProperties } = own.inputSchema;
    if (type !== "object") throw new Error(`McpTools: input of "${own.name}" is not an object`);
    const known = new Set(Object.keys(properties));

    this.add({ ...own, settings }, async (args, caller) => {
      if (!additionalProperties)
        refuse(unknownOf(Object.keys(args).filter((key) => !known.has(key))));
      const value = await call(args, caller);
      if (value instanceof Error) throw value;
      return typeof value === "string"
        ? success(value, false, own.outputSchema)
        : success(JSON.stringify(value) ?? "", true);
    });
  }

  private addRoute(route: AomRoute, { docs, prefix = "" }: McpSource, schemas: Schemas) {
    const ident = route.endpoint.$.toString();
    const fail = (reason: string) => new Error(`McpTools: ${ident}: ${reason}`);

    const described = docs.operationOf(route);
    if (!described) throw fail("`docs` is not the document its router was built with");
    const operation = plain(described.operation) as Operation;

    const places = new Map<string, Place>();
    const properties: Schemas = {};
    const required: string[] = [];
    const defaults: Arguments = {};
    const addField = (name: string, place: Place, schema: McpSchema, isRequired?: boolean) => {
      const taken = places.get(name);
      // steps of one chain may describe the same parameter twice: the last one wins, as in the document
      if (taken && taken.from !== place.from) {
        throw fail(`"${name}" is both in ${taken.from} and in ${place.from}`);
      }
      places.set(name, { ...place, schema });
      properties[name] = schema;
      if (!isRequired) return;
      // the route itself may refuse a request without the field, so the default is sent for the model
      if (schema.default !== undefined) defaults[name] = schema.default;
      else if (!required.includes(name)) required.push(name);
    };

    const parameters = operation.parameters;
    const ofParameter = ({ schema, description }: Parameter): McpSchema =>
      description && !schema.description ? { ...schema, description } : schema;

    const { pathNames } = described;
    compilePath(route.path).paramNames.forEach((key) => {
      const found = parameters
        .filter((item) => item.in === "path" && pathNames[item.name] === key)
        .pop();
      const schema = found ? ofParameter(found) : { type: "string" };
      addField(found?.name ?? key, { from: "params", key }, schema, true);
    });
    parameters
      .filter((item) => item.in === "query")
      .forEach((item) => {
        addField(item.name, { from: "query", key: item.name }, ofParameter(item), item.required);
      });

    const { requestBody } = operation;
    let open = false;
    if (requestBody) {
      const schema = resolve(requestBody.content["application/json"]?.schema, schemas);
      open = Boolean(schema?.additionalProperties);
      if (!schema || !(schema.properties || open)) {
        throw fail("the body is not a JSON object with described fields");
      }
      Object.entries(schema.properties ?? {}).forEach(([key, value]) => {
        addField(key, { from: "body", key }, value, schema.required?.includes(key));
      });
    }

    const outputSchema = outputOf(operation.responses, schemas);
    if (outputSchema === null) throw fail("the response is a file or a stream");

    const { name, settings } = route.markers[MCP_POINT_MARKER] as McpMark;
    const tool: McpTool = {
      name: name ?? `${prefix}${ident}`,
      title: operation.summary,
      description: operation.description,
      inputSchema: selfContained(
        { type: "object", properties, required, additionalProperties: open },
        schemas,
      ),
      outputSchema: outputSchema && selfContained(outputSchema, schemas),
      settings,
      route,
    };

    this.add(tool, async (args, { preset, headers }) => {
      const call = {
        ...spread({ ...structuredClone(defaults), ...args }, places, schemas, open),
        preset,
        headers,
      };
      if (!requestBody) delete call.body;
      return answerOf(route, call, tool.outputSchema);
    });
  }
}

const text = (value: string): McpResult["content"] => [{ type: "text", text: value }];

/** A copy without anything JSON can't carry, as in the published document. */
const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

const unknownOf = (names: string[]): ErrorIssue[] =>
  names.map((property) => ({ property, message: messages.MCP_ARGUMENT_UNKNOWN }));

function refuse(issues: ErrorIssue[]) {
  if (issues.length) throw new WrongDataResponse(messages.ERROR_WRONG_DATA, issues);
}

// where a schema is put together from parts, its own `properties` are not the whole list
const PARTS = ["allOf", "anyOf", "oneOf", "patternProperties"];

/** Paths of fields inside `value` that its schema doesn't have: validation in the route drops them without a word. */
function extraIn(
  value: unknown,
  declared: McpSchema | undefined,
  schemas: Schemas,
  at: string,
): string[] {
  // `anyOf` of a schema and `null` is how a nullable component is written
  const variants = declared?.anyOf?.filter(({ type }) => type !== "null") ?? [];
  const schema = resolve(variants.length === 1 ? variants[0] : declared, schemas);
  if (!schema) return [];
  if (Array.isArray(value)) {
    return value.flatMap((item, index) =>
      extraIn(item, schema.items ?? schema, schemas, `${at}.${index}`),
    );
  }
  const { properties, additionalProperties, items } = schema;
  if (!isObject(value) || additionalProperties) return [];
  // the route checks a single object given for a list by the rules of its items
  if (!properties) return items ? extraIn(value, items, schemas, at) : [];
  if (PARTS.some((keyword) => schema[keyword])) return [];
  return Object.entries(value).flatMap(([key, inner]) => {
    const name = `${at}.${key}`;
    return Object.hasOwn(properties, key) ? extraIn(inner, properties[key], schemas, name) : [name];
  });
}

/** Puts arguments back where the route reads them; a field with no place is refused, not dropped. */
function spread(args: Arguments, places: Map<string, Place>, schemas: Schemas, open: boolean) {
  const given = { params: new Map(), query: new Map(), body: new Map<string, unknown>() };
  const issues: ErrorIssue[] = [];
  Object.entries(args).forEach(([property, value]) => {
    const place: Place | undefined =
      places.get(property) ?? (open ? { from: "body", key: property } : undefined);
    if (!place) {
      issues.push(...unknownOf([property]));
    } else if (place.from === "body") {
      given.body.set(place.key, value);
      issues.push(...unknownOf(extraIn(value, place.schema, schemas, property)));
    } else if (value !== null && value !== undefined) {
      // an address carries only text
      const isPlain = [value].flat().every((item) => typeof item !== "object");
      if (!isPlain || (place.from === "params" && Array.isArray(value))) {
        issues.push({ property, message: messages.MCP_ARGUMENT_NOT_PLAIN });
      } else {
        const asText = Array.isArray(value) ? value.map(String) : String(value);
        given[place.from as "params" | "query"].set(place.key, asText);
      }
    }
  });
  places.forEach(({ from, key }, property) => {
    const isGiven = given.params.has(key) || issues.some((issue) => issue.property === property);
    // the rest is checked by the route; without a path parameter the request wouldn't reach it
    if (from === "params" && !isGiven) {
      issues.push({ property, message: messages.MCP_ARGUMENT_REQUIRED });
    }
  });
  refuse(issues);
  return {
    params: Object.fromEntries(given.params),
    query: Object.fromEntries(given.query),
    body: Object.fromEntries(given.body) as unknown,
  };
}

async function answerOf(route: AomRoute, call: InvokeCall, outputSchema?: McpSchema) {
  const { status, headers, body } = await invoke(route, call);
  if (body instanceof Readable) {
    body.destroy();
    console.error(`MCP tool error: ${route.endpoint.$.toString()} answered with a stream`);
    throw new ServerErrorResponse(messages.SERVER_ERROR);
  }
  if (status < 200 || status > 299) return { content: text(body), isError: true as const };
  const isJson = String(headers["content-type"]).startsWith("application/json");
  return success(body, isJson, outputSchema);
}

/** `body` is JSON or a plain text; a plain text is structured content only where a schema promises it. */
function success(body: string, isJson: boolean, outputSchema?: McpSchema): McpResult {
  const content = text(body);
  if (isJson) return body ? { content, structuredContent: JSON.parse(body) } : { content };
  return outputSchema ? { content, structuredContent: body } : { content };
}

/** Schema of the first successful response; `undefined` — not described or a text, `null` — can't be shown to a model. */
function outputOf(
  responses: Operation["responses"],
  schemas: Schemas,
): McpSchema | undefined | null {
  const contents = Object.keys(responses)
    .filter((status) => /^2\d\d$/.test(status))
    .sort()
    .map((status) => responses[status].content ?? {});
  const json = contents.find((content) => content["application/json"]);
  if (json) return resolve(json["application/json"].schema, schemas);
  const types = contents.flatMap((content) => Object.keys(content));
  const isText = (type: string) => /^text\/(?!event-stream)/.test(type);
  return types.length && !types.some(isText) ? null : undefined;
}

/** Follows a `$ref` at the top: protocol clients look at `type` and `properties` of the root itself. */
function resolve(schema: McpSchema | undefined, schemas: Schemas): McpSchema | undefined {
  if (!schema?.$ref) return schema;
  const { $ref, ...own } = schema;
  return { ...resolve(schemas[$ref.slice(OpenApi.refPointerPrefix.length)], schemas), ...own };
}

/** The schema with every component it refers to in its own `$defs`: a tool has no document around it. */
function selfContained(root: McpSchema, schemas: Schemas): McpSchema {
  const defs = new Map<string, unknown>();
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (!node || typeof node !== "object") return node;
    const entries = Object.entries(node).map(([key, value]) => {
      if (key !== "$ref" || typeof value !== "string") return [key, walk(value)];
      if (!value.startsWith(OpenApi.refPointerPrefix)) return [key, value];
      const name = value.slice(OpenApi.refPointerPrefix.length);
      if (!defs.has(name)) {
        // the place is taken first: a component may refer to itself
        defs.set(name, undefined);
        defs.set(name, walk(schemas[name]));
      }
      return [key, `#/$defs/${name}`];
    });
    return Object.fromEntries(entries);
  };
  const schema = walk(root) as McpSchema;
  return defs.size ? { ...schema, $defs: Object.fromEntries(defs) as Schemas } : schema;
}
