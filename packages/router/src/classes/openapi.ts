import { Schemer, SchemasCollector } from "@aom-js/schemer";

import type {
  InfoObject, MediaTypeObject, OpenAPIObject, OperationObject, PathsObject, ResponseObject,
} from "openapi3-ts/oas32";
import * as constants from "../constants";
import {
  FwdContainer,
  ThisRefContainer,
  RouteRefContainer,
  AomRoute,
  AomCursor,
  TagsRules,
  OpenApiPossibleSchema,
  OpenApiSchemaObject,
  OpenApiSecuritySchema,
  HTTPMethods,
} from "../common";
import { PATH_PARAM } from "../common/path";

type HttpMethodOperations = Record<HTTPMethods, OperationObject>;

/** Re-exported `openapi3-ts/oas32` types: `InfoObject` is what `OpenApi`'s constructor accepts, `OpenAPIObject` is what `toJSON()` produces. */
export type { InfoObject, OpenAPIObject };

/** What {@link OpenApi.operationOf} knows about a route. */
export declare interface RouteOperation {
  /** The route's operation as it stands in the document; shared with it, so not to be changed. */
  operation: OperationObject;
  /** Documented name of a path parameter → its name in the route's template (`:name`). */
  pathNames: Record<string, string>;
}

/**
 * Accumulates an OpenAPI 3.2 document while `Router` builds routes, then renders the
 * final JSON with `toJSON()`. Create one instance, pass it to `new Router(root, docs)`
 * (which calls `registerPath` for every built route), then call `docs.toJSON()` once
 * routing is set up.
 *
 * @example
 * ```ts
 * import { Router, OpenApi } from "@aom-js/router";
 *
 * const docs = new OpenApi({ title: "app", version: "1" });
 * const router = new Router(RootController, docs);
 * const document = docs.toJSON(); // ready to serve at /openapi.json
 * ```
 */
export class OpenApi {
  /** Prefix used for component schema `$ref`s, e.g. `"#/components/schemas/ItemDto"`. */
  static readonly refPointerPrefix = "#/components/schemas/";

  /** String joining merged tag names when `\@MergeNextTags` accumulates more than one, e.g. `"Section > Tag"`. */
  static tagsSeparator = " > ";

  /** OpenAPI version of every document this generator renders: the version is the generator's, not the application's. */
  static readonly version = "3.2.0";

  /**
   * Replaces a `\@PathParameters` key in a route path with `{name}`: the first occurrence not
   * followed by a word character, so the key may sit inside a segment (`id-:countryId(...)`)
   * but `:id` does not hit `:id2`.
   */
  static replacePathKey(path: string, key: string, name: string): string {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return path.replace(new RegExp(`${escaped}(?!\\w)`), () => `{${name}}`);
  }

  private info: InfoObject;

  private tagsSet = new Set<string>();

  private securityMap = new Map<string, OpenApiSecuritySchema>();

  private paths: PathsObject = {};

  // WebSocket points by path: OpenAPI has no method for them, so they live in the `x-websockets` extension
  private sockets: Record<string, OperationObject> = {};

  private operations = new Map<AomRoute, RouteOperation>();

  private schemer = new Schemer(OpenApi.refPointerPrefix);

  private collector = new SchemasCollector(this.schemer);

  /**
   * @param info - the document's `info` (title, version, description, contact, ...); everything
   *   else in the document — `openapi`, `tags`, `paths`, `components` — is generated
   */
  constructor(info: InfoObject) {
    this.info = info;
  }

  /**
   * Turns one built `AomRoute` into an OpenAPI operation and stores it under
   * `paths[route.path][route.method]`. Called once per route by `Router`'s
   * constructor — application code normally doesn't call this directly.
   *
   * A WebSocket point (`\@WebSocketPoint`) is built the same way but stored under
   * `x-websockets[route.path]`: its handshake is an HTTP request answered with `101`, so
   * `\@Responses({ status: 101, schema })` describes the frames the server sends and
   * `\@RequestBody({ schema })` the frames it receives.
   *
   * Walks the route's cursors in order and accumulates, across all of them:
   * - **tags** — the active `TagsRules` (switched by `\@ReplaceNextTags`/`\@MergeNextTags`/
   *   `\@IgnoreNextTags` on any cursor) decides whether each `\@UseTag` cursor replaces,
   *   merges into, or is dropped from the running tag list; the final list is joined
   *   with `OpenApi.tagsSeparator`;
   * - **path parameters** (`\@PathParameters`) — the key is replaced with `{name}` in the
   *   operation's path (`OpenApi.replacePathKey`: also inside a segment, but `:id` does
   *   not hit `:id2`);
   * - **other parameters** (`\@QueryParameters`/`\@CookieParameters`/`\@Parameters`);
   * - **responses** (`\@Responses`) — merged by status + content type: another type joins
   *   the status's `content` (the description of the status stays), the same type is
   *   replaced by the last cursor together with the description; `isArray: true` wraps
   *   the schema of its own type as `{type: "array", items}`;
   *   `events` renders an event stream — `itemSchema` (see `eventsItemSchema`) and
   *   `schema: {type: "array", items: itemSchema}`, `text/event-stream` by default;
   * - **security** (`\@Security`) — registered once per class name via
   *   `storeSecurityScheme`;
   * - **request body** (`\@RequestBody`) — last cursor wins.
   *
   * Every schema passes through `schemaExtract`, which resolves `ThisRef`/`RouteRef`
   * containers and renders component classes to `{$ref}`.
   *
   * @param route - a route built by `Router`
   */
  registerPath(route: AomRoute): void {
    const { endpoint, cursors } = route;
    let { method, path } = route;
    // const idParts = [];
    // console.log(
    //   "build route openapi",
    //   route.endpoint.$._.target.name,
    //   route.endpoint.$._.property?.toString(),
    //   route.path,
    //   route.method
    // );
    // console.log("================");
    // operation id

    const operationId = endpoint.$.toString();
    // create a stub for the current method
    const currentMethod: OperationObject = {
      // carry over the description and title from the direct method
      operationId,
      summary: endpoint.$.title,
      description: endpoint.$.description,
      parameters: [],
      responses: {},
      security: [],
    };

    const pathNames: Record<string, string> = {};
    this.operations.set(route, { operation: currentMethod, pathNames });

    let tags: string[] = []; // tags to merge

    let nextTagRule = TagsRules.REPLACE; // tag-assembly rule, defaults to replace

    // let nextTagRule = constants.NEXT_TAGS_REPLACE; // tag-assembly rule, defaults to replace

    cursors.forEach((cursor: AomCursor) => {
      /*
      const { $ } = cursor;
      const { target, property } = $._;
      // this procedure exists so the delay stack isn't re-run on the same cursor —
      // i.e. within one isolated context it runs exactly once and is then removed from the queue
      if ($.openApi.delayStack.length) {
        while ($.openApi.delayStack.length) {
          const handler = $.openApi.delayStack.shift();
          // run the delayed actions
          if (handler instanceof FwdContainer) {
            Reflect.decorate([...handler.exec()], target, property!);
          } else if (handler instanceof ThisRefContainer) {
            Reflect.decorate([...handler.exec(cursor.$._.target)], target, property!);
          } else if (handler instanceof RouteRefContainer) {
            Reflect.decorate([...handler.exec(cursor.endpoint!.$._.target)], target, property!);
          }
        }
        // apply any pending delayed calls
        $._.apply();
      }
      */

      // console.log("delayStack success started");
      // collect the tags
      const { tag } = cursor.$.openApi;
      // the rule switches on any cursor carrying it, with or without its own @UseTag
      nextTagRule = tag.rule || nextTagRule;
      if (tag.$) {
        if (nextTagRule !== TagsRules.IGNORE) {
          const tagName = tag.$.title || tag.$._.target.name;
          // on a tag replacement, overwrite the last value
          if (nextTagRule === TagsRules.REPLACE) {
            tags[tags.length - 1 < 0 ? 0 : tags.length - 1] = tagName;
          } else if (nextTagRule === TagsRules.MERGE) {
            // otherwise append the tag to the list
            tags.push(tagName);
          }
        }
      }

      cursor.$.openApi.path.forEach((structure) => {
        Object.keys(structure).forEach((key) => {
          const value = structure[key];
          // replace the key with the argument placeholder; the key may sit inside a segment
          // ("id-:countryId"), but must not be the start of a longer name (":id" in ":id2")
          path = OpenApi.replacePathKey(path, key, value.name);
          const [, param] = key.match(PATH_PARAM) ?? [];
          if (param) pathNames[value.name] = param;
          const schema = this.schemaExtract(value.schema, cursor, `parameter ${value.name}`);
          // console.log("parse parameters", path, value, schema);
          // maybe this parameter should be checked for having already been processed in this request, to avoid re-adding it
          currentMethod.parameters!.push({ ...value, schema, in: "path", required: true });
        });
      });

      cursor.$.openApi.parameters.forEach((parameter) => {
        // this is where a generic schema parser that extracts and records the relevant values would go
        const schema = this.schemaExtract(parameter.schema, cursor, `parameter ${parameter.name}`);
        // console.log("parse parameters", parameter, schema);
        // maybe this parameter should be checked for having already been processed in this request, to avoid re-adding it
        currentMethod.parameters!.push({ ...parameter, schema });
      });

      cursor.$.openApi.responses.forEach((response) => {
        let contentType: string;
        let media: MediaTypeObject;
        if (response.events) {
          contentType = response.contentType ?? "text/event-stream";
          const itemSchema = this.eventsItemSchema(response.events, cursor, operationId);
          // OpenAPI 3.2: `schema` of a sequential media type models the whole content as an
          // array of items — tools that don't know `itemSchema` still see the events
          media = { schema: { type: "array", items: itemSchema }, itemSchema } as MediaTypeObject;
        } else {
          contentType = response.contentType ?? "application/json";
          const schema = this.schemaExtract(response.schema, cursor, "response");
          media = { schema: response.isArray ? { type: "array", items: schema } : schema };
        }
        // merge key is status + content type: a new type joins the status keeping its description,
        // the same type replaces its entry and the description (the last cursor wins, as before)
        const known = currentMethod.responses![response.status] as ResponseObject | undefined;
        const joins = known?.content && !(contentType in known.content);
        currentMethod.responses![response.status] = {
          description: joins ? known.description : response.description,
          content: { ...known?.content, [contentType]: media },
        };
      });

      // if a security scheme is set
      if (cursor.$.openApi.security) {
        // store and extract it from the cursor
        const name = this.storeSecurityScheme(cursor);
        // and record it for the current method
        currentMethod.security!.push({ [name]: [] });
      }

      const { requestBody } = cursor.$.openApi;
      // if the cursor's context expects a request body, record the relevant value
      if (requestBody) {
        const { contentType = "application/json", description } = requestBody;
        const schema = this.schemaExtract(requestBody.schema, cursor, "body");
        currentMethod.requestBody = { description, content: { [contentType]: { schema } } };
      }
    });

    // if any tags were collected
    if (tags.length) {
      // record them for the current method, joined with the separator
      currentMethod.tags = [tags.join(OpenApi.tagsSeparator)];
      // and store into the matching set
      this.tagsSet.add(currentMethod.tags[0]);
    }

    // by the route, not by the method's `isWebsocket`: one method may be both a socket and an endpoint
    if (method === "sockets") {
      this.sockets[path] = currentMethod;
      return;
    }
    // make sure the path exists
    if (!this.paths[path]) this.paths[path] = {} as HttpMethodOperations;
    // finally add the path and method to the overall list
    Object.assign(this.paths[path], { [method]: currentMethod });
  }

  /**
   * Item schema of an event stream: one variant — the frame's `data` (JSON text whose
   * `contentSchema` is the envelope `{ type, [type]: value }`: `type` is an `enum` of the
   * dictionary keys, one property per key with its schema), `id`, `retry`. The rule "the value is
   * under the key named by `type`" is not expressed — the registry builds and checks the envelope.
   *
   * @throws {Error} `RESPONSE_EVENTS_DEFINE_ERROR` for an empty dictionary or the key `type` (taken by the envelope's type)
   */
  private eventsItemSchema(
    events: Record<string, OpenApiPossibleSchema>,
    cursor: AomCursor,
    operationId: string,
  ) {
    const names = Object.keys(events);
    if (!names.length || names.includes("type")) {
      throw new Error(`${constants.RESPONSE_EVENTS_DEFINE_ERROR}: ${operationId}`);
    }
    const values = names.map((name) => [name, this.schemaExtract(events[name], cursor, `event ${name}`)]);
    return {
      type: "object",
      required: ["data"],
      properties: {
        data: {
          type: "string",
          contentMediaType: "application/json",
          contentSchema: {
            type: "object",
            required: ["type"],
            properties: { type: { enum: names }, ...Object.fromEntries(values) },
          },
        },
        id: { type: "string" },
        retry: { type: "integer" },
      },
    };
  }

  /** Registers `cursor`'s `\@Security` schema once per class name and returns that name for use as the security requirement key. */
  private storeSecurityScheme(cursor: AomCursor): string {
    const { name } = cursor.$._.target;
    if (!this.securityMap.get(name)) {
      this.securityMap.set(name, cursor.$.openApi.security!);
    }
    return name;
  }

  /**
   * Resolves a schema declaration to its rendered form: executes a `ThisRef`/`RouteRef`
   * container if present, then hands the result to `SchemasCollector.extract` (from
   * `@aom-js/schemer`), which turns a component class into `{$ref}` and records its
   * rendered shape in `components.schemas`, or passes a plain schema object through.
   *
   * @param kind - what the schema describes (`response`, `body`, `parameter <name>`,
   *   `event <name>`), for the error message
   * @throws {Error} `OPENAPI_SCHEMA_UNDEFINED_ERROR` when the schema is (or resolves to)
   *   `undefined`/`null` — e.g. a base class step reading a static its subclass didn't set
   */
  private schemaExtract(value: OpenApiPossibleSchema, cursor: AomCursor, kind: string) {
    //
    let schema: any;
    if (value instanceof ThisRefContainer) {
      schema = value.exec(cursor.$._.target);
    } else if (value instanceof RouteRefContainer) {
      schema = value.exec(cursor.endpoint!.$._.target);
    } else {
      schema = value;
    }
    // fail here, with the step's address: further down schemer/core fail without one
    if (schema == null) {
      const step = cursor.$.toString();
      throw new Error(`${constants.OPENAPI_SCHEMA_UNDEFINED_ERROR}: ${kind} of ${step}`);
    }

    // component classes and their cascade of relations are collected by schemer's shared collector
    return this.collector.extract(schema);
  }

  /** The operation built from `route`; `undefined` when the route was registered in another document. */
  operationOf(route: AomRoute): RouteOperation | undefined {
    return this.operations.get(route);
  }

  /** Component schemas collected so far by name — what `$ref`s of the operations point to. */
  get schemas(): Record<string, OpenApiSchemaObject> {
    return Object.fromEntries(this.collector.components);
  }

  /**
   * Renders the final OpenAPI document: `openapi` is `OpenApi.version`, `info` is the
   * constructor's argument, `tags`/`paths`/`components` (`securitySchemes`, `schemas`) are
   * strictly what was generated from routes.
   *
   * @returns a plain, JSON-serializable OpenAPI document (round-tripped through
   *   `JSON.stringify`/`JSON.parse` to strip any non-serializable leftovers)
   */
  toJSON(): OpenAPIObject {
    const securitySchemes = Object.fromEntries(this.securityMap);
    const { schemas } = this;
    return JSON.parse(
      JSON.stringify({
        openapi: OpenApi.version,
        info: this.info,
        components: { securitySchemes, schemas },
        tags: [...this.tagsSet].map((name) => ({ name })),
        paths: this.paths,
        ...(Object.keys(this.sockets).length ? { "x-websockets": this.sockets } : {}),
      }),
    );
  }
}
