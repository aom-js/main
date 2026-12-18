import { Readable } from "node:stream";
import {
  Before,
  Body,
  Controller,
  Ctx,
  Delete,
  Get,
  Headers,
  Middleware,
  Post,
  RequestBody,
  Responses,
  This,
  Title,
} from "@aom-js/router";

//
import { messages } from "../constants";
import { type McpCaller, type McpTool, type McpTools } from "../mcp/tools";
import {
  MCP_HANDSHAKE_VERSION,
  MCP_VERSION,
  readMessage,
  RpcCode,
  RpcError,
  SERVER_INFO_KEY,
  type RpcMessage,
} from "../mcp/protocol";
import { AccessDenyResponse, ErrorMessage } from "../responses";
import { type HttpCtx } from "../types";

/** How the server introduces itself to MCP clients. */
export declare interface McpServerInfo {
  name: string;
  version: string;
  title?: string;
  description?: string;
  websiteUrl?: string;
}

/**
 * MCP endpoint: lets programs with a language model list the tools of `McpTools` and call them. One
 * address, `POST`, a JSON answer, no sessions. Two revisions of the protocol are served side by
 * side: `2026-07-28` (`server/discover`, every request carries its version) and `2025-11-25`
 * (`initialize`, `ping`); `tools/list` and `tools/call` are common.
 *
 * A subclass sets `tools` and `info` and answers two questions: who is calling (`identify`) and which
 * tools they may see (`visible`). A refusal of a tool is a result with `isError`; an unknown or
 * hidden tool is a protocol error, the same for both.
 *
 * @example
 * ```ts
 * import { AuthRequiredResponse, BaseMcpController, type McpTool } from "@aom-js/api";
 * import { Bridge, Controller } from "@aom-js/router";
 *
 * \@Controller()
 * class Mcp extends BaseMcpController {
 *   static readonly info = { name: "shop", version: "1.0.0" };
 *
 *   static async identify({ headers }: IncomingMessage) {
 *     const user = await findByToken(headers.authorization);
 *     if (!user) throw new AuthRequiredResponse("APP:WRONG_TOKEN");
 *     return { preset: [[CurrentUser, user]] };
 *   }
 * }
 *
 * \@Controller()
 * \@Bridge("/mcp", Mcp)
 * class Root {}
 *
 * // once the routers are built
 * Mcp.tools = new McpTools([{ router, docs }]);
 * ```
 */
@Controller()
export class BaseMcpController {
  /** The tools served; set it before the server takes requests. */
  static tools: McpTools<never>;

  static readonly info: McpServerInfo;

  /** Advice for the model on how to use the server as a whole. */
  static readonly instructions?: string;

  /** Origins (`https://app.example.com`) of web pages allowed to call; a request without `Origin` is not from a page. */
  static readonly allowedOrigins: string[] = [];

  /** How many tools one page of `tools/list` holds. */
  static readonly pageSize: number = 50;

  /** Who is calling, found by `Enter`. */
  caller!: McpCaller;

  /**
   * Who is calling: what to put into the state of the called route and which headers to give it. Runs
   * for every request, before its body is read. The base implementation always throws: an
   * endpoint without a check would be open to everyone.
   *
   * @throws {ErrorMessage} to refuse, e.g. `AuthRequiredResponse` — the HTTP answer gets its status
   */
  static async identify(_req: HttpCtx["req"]): Promise<McpCaller> {
    throw new Error("`identify` must be overloaded for every `BaseMcpController` child");
  }

  /** Whether `caller` may see `tool`: a hidden one is neither listed nor called. */
  static visible(_tool: McpTool, _caller: McpCaller): boolean | Promise<boolean> {
    return true;
  }

  /**
   * Middleware: refuses foreign web pages.
   *
   * @throws {AccessDenyResponse} 403, when `Origin` is not in `allowedOrigins`
   */
  @Middleware()
  @Responses(AccessDenyResponse.JSONSchema())
  static async CheckOrigin(@Ctx() { req }: HttpCtx) {
    const { origin } = req.headers;
    if (origin && !this.allowedOrigins.includes(origin)) {
      throw new AccessDenyResponse(messages.ERROR_ACCESS_DENY);
    }
  }

  /** Middleware: finds the caller; what `identify` throws is the HTTP answer. */
  @Middleware()
  static async Enter(@Ctx() { req }: HttpCtx, @This() self: BaseMcpController) {
    self.caller = await this.identify(req);
  }

  /** `POST`: one JSON-RPC message of the protocol. */
  @Post()
  @Title(messages.CONTROLLERS_MCP_ENDPOINT)
  @Before(BaseMcpController.CheckOrigin, BaseMcpController.Enter)
  @RequestBody({ schema: { type: "object" } })
  @Responses({
    status: 200,
    description: messages.CONTROLLERS_MCP_ENDPOINT,
    schema: { type: "object" },
  })
  static async Handle(
    @Headers() headers: Record<string, string | string[]>,
    @Body() body: unknown,
    @Ctx() { res }: HttpCtx,
    @This() { caller }: BaseMcpController,
  ) {
    const message = readMessage(body, headers);
    const { id, isModern } = message;
    if (id === undefined) {
      res.statusCode = 202;
      return Readable.from([]);
    }
    try {
      const result = await this.resultOf(message, caller);
      const meta = { _meta: { [SERVER_INFO_KEY]: this.info } };
      return {
        jsonrpc: "2.0",
        id,
        result: isModern ? { resultType: "complete", ...result, ...meta } : result,
      };
    } catch (err) {
      // returned, not thrown: an error of the method itself is an ordinary answer with status 200
      if (err instanceof RpcError && err.status === 200) return err.toJSON();
      throw err;
    }
  }

  /** `GET` and `DELETE` belong to streams and sessions of older revisions: there are none here. */
  @Get()
  @Delete()
  @Title(messages.CONTROLLERS_MCP_POST_ONLY)
  @Before(BaseMcpController.CheckOrigin)
  static async PostOnly(@Ctx() { res }: HttpCtx) {
    res.setHeader("Allow", "POST");
    throw new ErrorMessage(messages.CONTROLLERS_MCP_POST_ONLY, 405);
  }

  private static async resultOf(message: RpcMessage, caller: McpCaller): Promise<object> {
    const { id, method, params, isModern } = message;
    const about = { capabilities: { tools: {} }, instructions: this.instructions };
    // what is visible depends on the caller and may change at any moment
    const caching = isModern ? { ttlMs: 0, cacheScope: "private" } : {};

    if (method === "tools/list") return { ...(await this.page(message, caller)), ...caching };
    if (method === "tools/call") return this.callTool(message, caller);
    if (isModern && method === "server/discover") {
      return { supportedVersions: [MCP_VERSION, MCP_HANDSHAKE_VERSION], ...about, ...caching };
    }
    if (method === "initialize" && typeof params.protocolVersion === "string") {
      // a client that asked for another version decides itself whether this one suits it
      return { protocolVersion: MCP_HANDSHAKE_VERSION, serverInfo: this.info, ...about };
    }
    if (!isModern && method === "ping") return {};
    const status = isModern ? 404 : 200;
    throw new RpcError(status, RpcCode.MethodNotFound, "Method not found", id);
  }

  private static async page({ id, params, isModern }: RpcMessage, caller: McpCaller) {
    const { list } = this.tools;
    // the cursor is the last name shown: it holds even if other tools appear or hide between pages
    const last = params.cursor && Buffer.from(String(params.cursor), "base64url").toString();
    const start = last ? list.findIndex(({ name }) => name === last) + 1 : 0;
    // a hidden name must look like one that doesn't exist
    if (last && !(start && (await this.visible(list[start - 1], caller)))) {
      throw new RpcError(200, RpcCode.InvalidParams, "Unknown cursor", id);
    }

    const shown: McpTool[] = [];
    for (const tool of list.slice(start)) {
      if (!(await this.visible(tool, caller))) continue;
      if (shown.length === this.pageSize) {
        const { name } = shown[shown.length - 1];
        return {
          tools: shown.map((item) => describe(item, isModern)),
          nextCursor: Buffer.from(name).toString("base64url"),
        };
      }
      shown.push(tool);
    }
    return { tools: shown.map((item) => describe(item, isModern)) };
  }

  private static async callTool({ id, params, isModern }: RpcMessage, caller: McpCaller) {
    const { name, arguments: args = {} } = params;
    if (typeof args !== "object" || args === null || Array.isArray(args)) {
      throw new RpcError(200, RpcCode.InvalidParams, "`arguments` must be an object", id);
    }
    const tool = this.tools.get(name as string);
    if (!tool || !(await this.visible(tool, caller))) {
      throw new RpcError(200, RpcCode.InvalidParams, `Unknown tool: ${name}`, id);
    }
    const { structuredContent, ...result } = await this.tools.call(
      tool.name,
      args as Record<string, unknown>,
      // what `identify` returned is what these tools were declared for
      caller as never,
    );
    const isShown = structuredContent !== undefined && (isModern || isRecord(structuredContent));
    return isShown ? { ...result, structuredContent } : result;
  }
}

const isRecord = (value: unknown) =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The older revision knows only objects as structured results. */
function describe(tool: McpTool, isModern: boolean) {
  const { name, title, description, inputSchema, outputSchema } = tool;
  const isShown = isModern || outputSchema?.type === "object";
  return {
    name,
    title,
    description,
    inputSchema,
    outputSchema: isShown ? outputSchema : undefined,
  };
}
