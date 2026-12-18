import {
  AomRoute,
  AomViaKind,
  Controller,
  Marker,
  UseMarker,
  type AomCursor,
} from "@aom-js/router";

/** Route marker key under which {@link MCPPoint} stores a {@link McpMark}; `McpTools` collects routes by it. */
export const MCP_POINT_MARKER = "aom:mcpPoint";

/** The application's own settings of a tool: kept and handed back by the package, never interpreted. */
export declare type McpSettings = Record<string, unknown>;

/** What {@link MCPPoint} leaves in `route.markers[MCP_POINT_MARKER]`. */
export declare interface McpMark {
  /** Name given by hand; without it the tool is named after the method. */
  name?: string;
  settings: McpSettings;
}

/**
 * Endpoint decorator: offers the route to language models as an MCP tool. The mark alone opens
 * nothing: `McpTools` builds tools from marked routes, `BaseMcpController` serves them, and a call
 * goes through the whole chain of the route with all its checks. A `\@Nextpoint` method becomes a
 * tool only where it is connected as an endpoint: `\@Get(path, Class.method)` on a class.
 *
 * @param name - tool name, `[a-zA-Z0-9_-]{1,64}`; by default `Class_Method` with the prefix of
 * the module (see `McpSource.prefix`)
 * @param settings - the application's own data about the tool, see {@link McpSettings}
 * @throws {Error} when routes are built, if the method is not an HTTP endpoint
 *
 * @example
 * ```ts
 * import { MCPPoint } from "@aom-js/api";
 * import { Controller, Description, Get, Title } from "@aom-js/router";
 *
 * \@Controller()
 * class Orders {
 *   \@Get("/orders")
 *   \@Title("List orders")
 *   \@Description("Orders of the caller, newest first")
 *   \@MCPPoint({ readOnly: true })
 *   static async List() {
 *     return [];
 *   }
 * }
 * ```
 */
export function MCPPoint(settings?: McpSettings): MethodDecorator;
export function MCPPoint(name: string, settings?: McpSettings): MethodDecorator;
export function MCPPoint(first?: string | McpSettings, second?: McpSettings): MethodDecorator {
  const mark: McpMark =
    typeof first === "string" ? { name: first, settings: second ?? {} } : { settings: first ?? {} };

  // a local class with @Controller(), as in BodyOptions: only it triggers the deferred decorators
  @Controller()
  class McpMarker {
    @Marker()
    static Mark(route: AomRoute, cursor: AomCursor): void {
      const { isEndpoint, isNextpoint } = cursor.$.element;
      const isHere = cursor.via === AomViaKind.Endpoint && route.method !== "sockets";
      // a nextpoint connected by a class decorator, `@Get(path, Class.method)`, is an endpoint only there
      if (!isHere && !isEndpoint && !isNextpoint) {
        throw new Error(`@MCPPoint: ${cursor.$.toString()} is not an HTTP endpoint`);
      }
      // the same method may stand in another route as a @Next step: that route is not the tool
      if (isHere) {
        route.markers[MCP_POINT_MARKER] = mark;
      }
    }
  }

  return UseMarker(McpMarker.Mark);
}
