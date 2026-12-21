import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { once } from "node:events";
import { Readable } from "node:stream";
import type { AddressInfo } from "node:net";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  Before,
  Body,
  Bridge,
  Controller,
  Description,
  Get,
  Headers,
  Middleware,
  Next,
  Nextpoint,
  OpenApi,
  Params,
  PathParameters,
  Post,
  Query,
  QueryParameters,
  RequestBody,
  Responses,
  Router,
  This,
  Title,
  WebSocketPoint,
} from "@aom-js/router";
import type { ClassType } from "@aom-js/core";
import { ComponentSchema, PropertySchema } from "@aom-js/schemer";
import {
  AccessDenyResponse,
  AuthRequiredResponse,
  BaseMcpController,
  BodyBuilder,
  I18nizer,
  MCPPoint,
  MCP_POINT_MARKER,
  MCP_HANDSHAKE_VERSION,
  MCP_VERSION,
  McpTools,
  QueryStringBuilder,
  Server,
  UUIDParam,
  type HttpCtx,
  type McpCaller,
  type McpTool,
} from "@aom-js/api";

const run: string[] = [];
let exported: Readable | undefined;

@ComponentSchema()
class OrderLine {
  @PropertySchema.String({ description: "What" })
  title!: string;

  @PropertySchema.Type({ value: () => OrderLine, isArray: true, isOptional: true })
  parts?: OrderLine[];
}

@ComponentSchema()
class NewOrder {
  @PropertySchema.String({})
  customer!: string;

  @PropertySchema.Type({ value: () => OrderLine, isArray: true })
  lines!: OrderLine[];

  @PropertySchema.Number({ default: 1 })
  copies = 1;
}

@ComponentSchema()
class Pager {
  @PropertySchema.Number({ default: 10, minimum: 1 })
  limit = 10;
}

@ComponentSchema()
class OrderView {
  @PropertySchema.Any({})
  seen!: unknown;

  @PropertySchema.String({})
  user!: string;
}

@Controller()
class User {
  name = "from token";
}

@Controller()
class NewOrderBody extends BodyBuilder(NewOrder) {}

@Controller()
class PagerQuery extends QueryStringBuilder(Pager) {}

@Controller()
class OrderID extends UUIDParam("orderId") {}

@Controller()
class Gate {
  @Middleware()
  static async Trace() {
    run.push("trace");
  }

  @Middleware()
  static async Closed() {
    throw new AccessDenyResponse("APP:CLOSED");
  }
}

@Controller()
class Orders {
  @Get(`/${OrderID}/lines`)
  @Title("Order lines")
  @Description("Lines of one order")
  @Before(Gate.Trace)
  @Before(OrderID.PathID)
  @Before(PagerQuery.Query)
  @QueryParameters({
    name: "tags",
    in: "query",
    schema: { type: "array", items: { type: "string" } },
  })
  @Responses({ status: 200, schema: OrderView, description: "ok" })
  @MCPPoint({ subject: "orderId", name: "lines" })
  static async Lines(
    @This(OrderID) { value }: OrderID,
    @This(PagerQuery) { query }: PagerQuery,
    @Query("tags") tags: string[],
    @This(User) user: User,
    @Headers("x-from") from: string,
  ) {
    return { seen: { id: value, limit: query.limit, tags, from }, user: user.name };
  }

  @Post("/")
  @Before(NewOrderBody.Body)
  @Responses({ status: 200, schema: OrderView, description: "ok" })
  @MCPPoint({ toolName: "new_order", changes: true })
  static async Create(@This(NewOrderBody) { body }: NewOrderBody, @This(User) user: User) {
    return { seen: body, user: user.name };
  }

  @Get("/closed")
  @Before(Gate.Closed)
  @MCPPoint()
  static async Closed() {
    run.push("closed");
  }

  @Get("/broken")
  @MCPPoint()
  static async Broken() {
    throw new Error("secret");
  }

  @Get("/all")
  @Responses({ status: 200, schema: OrderLine, isArray: true, description: "ok" })
  @MCPPoint()
  static async All() {
    return [{ title: "a" }];
  }

  @Get("/note")
  @MCPPoint()
  static async Note() {
    return "plain note";
  }

  @Get("/export")
  @MCPPoint()
  static async Export() {
    exported = Readable.from(["a"]);
    return exported;
  }

  @Get("/secret")
  @MCPPoint({ hidden: true })
  static async Secret() {
    run.push("secret");
    return {};
  }

  @Get("/unmarked")
  static async Unmarked() {
    return {};
  }
}

interface AppCaller extends McpCaller {
  id: string;
}

@Controller()
class Mcp extends BaseMcpController {
  static readonly info = { name: "shop", version: "1.2.3" };
  static readonly instructions = "Ask for an order first";
  static readonly allowedOrigins = ["https://shop.test"];
  static readonly pageSize: number = 3;

  static async identify({ headers }: HttpCtx["req"]): Promise<AppCaller> {
    if (headers.authorization === "Bearer admin") return { id: "admin" };
    if (headers.authorization !== "Bearer good") throw new AuthRequiredResponse("APP:WRONG_TOKEN");
    const user = Object.assign(new User(), { name: "bot" });
    return { id: "bot", preset: [[User, user]], headers: { "X-From": "mcp" } };
  }

  static async visible({ settings }: McpTool, { id }: AppCaller) {
    return !settings.hidden || id === "admin";
  }
}

@Controller()
@Bridge("/orders", Orders)
@Bridge("/mcp", Mcp)
class Root {}

const build = (root: ClassType) => {
  const docs = new OpenApi({ title: "t", version: "1" });
  return { router: new Router(root, docs), docs };
};

const ORDER = "0b7bd0f4-6c0a-4d0f-9c0e-2f1f5a1c7d11";
let server: Server;
let address: URL;
let tools: McpTools<AppCaller>;

beforeAll(async () => {
  const source = build(Root);
  tools = new McpTools<AppCaller>(
    [{ ...source, prefix: "shop__" }],
    [
      {
        name: "brief",
        title: "Brief",
        inputSchema: { type: "object", properties: { part: { type: "string" } } },
        call: ({ part }, { id }) => {
          if (part === "wrong") throw new AccessDenyResponse("APP:NO_PART");
          return part === "text" ? "as text" : { part, id };
        },
      },
    ],
  );
  Mcp.tools = tools;
  const i18nizer = new I18nizer("en", "x-locale", "locale", {
    en: { "APP:CLOSED": "The shop is closed" },
  });
  server = new Server({ port: 0, url: "http://localhost" }, source.router, i18nizer);
  await once(server.server, "listening");
  address = new URL(`http://localhost:${(server.server.address() as AddressInfo).port}/mcp`);
});

afterAll(() => server.stop());
beforeEach(() => {
  run.length = 0;
});

const META = {
  "io.modelcontextprotocol/protocolVersion": MCP_VERSION,
  "io.modelcontextprotocol/clientCapabilities": {},
};

async function post(message: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(address, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer good", ...headers },
    body: typeof message === "string" ? message : JSON.stringify(message),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : undefined };
}

/** A request of the current revision, with headers a correct client sends. */
const modern = (
  method: string,
  params: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) =>
  post(
    { jsonrpc: "2.0", id: 1, method, params: { _meta: META, ...params } },
    {
      "mcp-protocol-version": MCP_VERSION,
      "mcp-method": method,
      ...(params.name ? { "mcp-name": String(params.name) } : {}),
      ...headers,
    },
  );

const legacy = (method: string, params: Record<string, unknown> = {}) =>
  post(
    { jsonrpc: "2.0", id: 1, method, params },
    { "mcp-protocol-version": MCP_HANDSHAKE_VERSION },
  );

describe("api: карта инструментов MCP", () => {
  it("в карте — только помеченные маршруты и свои инструменты, по порядку", () => {
    expect(tools.list.map(({ name }) => name)).toEqual([
      "shop__Orders_Lines",
      "new_order",
      "shop__Orders_Closed",
      "shop__Orders_Broken",
      "shop__Orders_All",
      "shop__Orders_Note",
      "shop__Orders_Export",
      "shop__Orders_Secret",
      "brief",
    ]);
  });

  it("вход собран из пути, строки запроса и описания; значение по умолчанию снимает обязательность", () => {
    const tool = tools.get("shop__Orders_Lines")!;
    expect(tool).toMatchObject({
      title: "Order lines",
      description: "Lines of one order",
      settings: { subject: "orderId", name: "lines" },
      inputSchema: {
        type: "object",
        properties: {
          orderId: { type: "string" },
          limit: { type: "number", default: 10 },
          tags: { type: "array" },
        },
        required: ["orderId"],
        additionalProperties: false,
      },
      outputSchema: { type: "object", required: ["seen", "user"] },
    });
    expect(tool.route!.endpoint.$.toString()).toBe("Orders_Lines");
    // toolName is taken out of the only argument, the rest is the settings
    expect(tools.get("new_order")!.settings).toEqual({ changes: true });
  });

  it("тело раскрыто в поля, вложенные компоненты — в $defs самой схемы", () => {
    const { inputSchema } = tools.get("new_order")!;
    expect(inputSchema.required).toEqual(["customer", "lines"]);
    expect(inputSchema.properties.lines.items).toEqual({ $ref: "#/$defs/OrderLine" });
    expect(inputSchema.$defs.OrderLine.properties.parts.items).toEqual({
      $ref: "#/$defs/OrderLine",
    });
    expect(JSON.stringify(inputSchema)).not.toContain("components/schemas");
  });

  it("параметр пути под другим именем в документе попадает в свой параметр маршрута", async () => {
    @Controller()
    class Renamed {
      @Get("/item/:id(\\d+)/:kind")
      @PathParameters({
        ":id": { name: "itemId", schema: { type: "integer" } },
        ":kind": { name: "kind", schema: { type: "string", default: "a" } },
      })
      @MCPPoint()
      static async One(@Params() params: object) {
        return params;
      }
    }
    const map = new McpTools([build(Renamed)]);
    expect(map.get("Renamed_One")!.inputSchema).toMatchObject({
      properties: { itemId: { type: "integer" }, kind: { type: "string" } },
      required: ["itemId"],
    });
    const result = await map.call("Renamed_One", { itemId: 7 }, {});
    expect(result.structuredContent).toEqual({ id: "7", kind: "a" });
  });

  it("обязательное поле со значением по умолчанию можно не передавать, даже если класс его не ставит", async () => {
    @ComponentSchema()
    class Sized {
      @PropertySchema.Number({ default: 10 })
      size!: number;

      @PropertySchema.String({ default: "x", isOptional: true })
      note?: string;
    }
    @Controller()
    class SizedBody extends BodyBuilder(Sized) {}
    @Controller()
    class Boxes {
      @Post("/")
      @Before(SizedBody.Body)
      @MCPPoint()
      static async Make(@This(SizedBody) { body }: SizedBody) {
        return body;
      }
    }
    const map = new McpTools([build(Boxes)]);
    expect(map.get("Boxes_Make")!.inputSchema.required).toEqual([]);
    // a field that may be absent stays absent: for an update this means "leave as is"
    expect((await map.call("Boxes_Make", {}, {})).structuredContent).toEqual({ size: 10 });
    expect((await map.call("Boxes_Make", { size: 3 }, {})).structuredContent).toEqual({ size: 3 });
  });

  it("ошибки сборки: имена, совпадение полей, тело и ответ не для модели, чужой документ", () => {
    @Controller()
    class BadName {
      @Get("/")
      @MCPPoint({ toolName: "with space" })
      static async A() {}
    }
    expect(() => new McpTools([build(BadName)])).toThrow('"with space"');

    @Controller()
    class Twice {
      @Get("/a")
      @MCPPoint({ toolName: "same" })
      static async A() {}

      @Get("/b")
      @MCPPoint({ toolName: "same" })
      static async B() {}
    }
    expect(() => new McpTools([build(Twice)])).toThrow("two tools");

    @Controller()
    class Clash {
      @Post("/:title")
      @RequestBody({ schema: OrderLine })
      @MCPPoint()
      static async A() {}
    }
    expect(() => new McpTools([build(Clash)])).toThrow(
      'Clash_A: "title" is both in params and in body',
    );

    @Controller()
    class Upload {
      @Post("/")
      @RequestBody({ schema: { type: "object" }, contentType: "multipart/form-data" })
      @MCPPoint()
      static async A() {}
    }
    expect(() => new McpTools([build(Upload)])).toThrow("Upload_A: the body is not");

    @Controller()
    class Feed {
      @Get("/")
      @Responses({ status: 200, description: "", events: { tick: { type: "string" } } })
      @MCPPoint()
      static async A() {}
    }
    expect(() => new McpTools([build(Feed)])).toThrow("Feed_A: the response is a file or a stream");

    const { router } = build(Twice);
    const { docs } = build(Twice);
    expect(() => new McpTools([{ router, docs }])).toThrow("not the document");
  });

  it("пометка только на эндпоинте; тот же метод шагом @Next чужой маршрут инструментом не делает", () => {
    @Controller()
    class Misplaced {
      @Middleware()
      @MCPPoint()
      static async Step() {}

      @Get("/")
      @Before(Misplaced.Step)
      static async A() {}
    }
    expect(() => build(Misplaced)).toThrow("Misplaced_Step is not an HTTP endpoint");

    @Controller()
    class Live {
      @WebSocketPoint("/live")
      @MCPPoint()
      static async Stream() {}
    }
    expect(() => build(Live)).toThrow("Live_Stream is not an HTTP endpoint");

    @Controller()
    class Shared {
      @Get("/shared")
      @Nextpoint()
      @MCPPoint()
      static async B() {}

      @Get("/other")
      @Next(Shared.B)
      static async A() {}
    }
    expect(new McpTools([build(Shared)]).list.map(({ name }) => name)).toEqual(["Shared_B"]);
  });

  it("эндпоинт, подключённый декоратором класса, — тоже инструмент", () => {
    @Controller()
    class Data {
      @Nextpoint()
      @MCPPoint()
      static async Page() {}
    }
    @Controller()
    @Get("/list", Data.Page)
    class Lists {
      @Get("/other")
      @Next(Data.Page)
      static async Other() {}
    }
    expect(new McpTools([build(Lists)]).list.map(({ name }) => name)).toEqual(["Data_Page"]);
  });

  it("группа: источник берёт только маршруты своей группы, без группы — только без неё", () => {
    @Controller()
    class Grouped {
      @Get("/plain")
      @MCPPoint({ readOnly: true })
      static async Plain() {}

      @Get("/admin")
      @MCPPoint({ toolGroup: "admin", readOnly: true })
      static async Admin() {}

      @Get("/bot")
      @MCPPoint({ toolGroup: "bot" })
      static async Bot() {}
    }
    const names = (toolGroup?: string) =>
      new McpTools([{ ...build(Grouped), toolGroup }]).list.map(({ name }) => name);
    expect(names()).toEqual(["Grouped_Plain"]);
    expect(names("admin")).toEqual(["Grouped_Admin"]);
    expect(names("bot")).toEqual(["Grouped_Bot"]);
    expect(names("other")).toEqual([]);
    // the group is for the package, as toolName: settings stay the application's own
    expect(new McpTools([{ ...build(Grouped), toolGroup: "admin" }]).list[0].settings).toEqual({
      readOnly: true,
    });
  });

  it("пометка без поля group, записанная вручную, — тоже без группы", () => {
    @Controller()
    class Manual {
      @Get("/manual")
      static async Read() {}
    }
    const source = build(Manual);
    source.router.routes[0].markers[MCP_POINT_MARKER] = { settings: {} };
    expect(new McpTools([source]).list.map(({ name }) => name)).toEqual(["Manual_Read"]);
  });
});

describe("api: вызов инструмента", () => {
  const caller: AppCaller = { id: "direct" };

  it("числа и списки доходят до маршрута как из адреса", async () => {
    const args = { orderId: ORDER, limit: 5, tags: ["a", 2] };
    const { structuredContent } = await tools.call("shop__Orders_Lines", args, caller);
    expect(structuredContent).toEqual({
      seen: { id: ORDER, limit: 5, tags: ["a", "2"] },
      user: "from token",
    });
    expect(run).toEqual(["trace"]);
  });

  it("лишний, пропущенный и составной аргументы — отказ до запуска маршрута", async () => {
    const args = { limit: { more: 1 }, color: "red" };
    const { isError, content } = await tools.call("shop__Orders_Lines", args, caller);
    expect(isError).toBe(true);
    expect(JSON.parse(content[0].text)).toEqual({
      message: "AOM_API:ERROR_WRONG_DATA",
      status: 400,
      data: [
        { property: "limit", message: "AOM_API:MCP_ARGUMENT_NOT_PLAIN" },
        { property: "color", message: "AOM_API:MCP_ARGUMENT_UNKNOWN" },
        { property: "orderId", message: "AOM_API:MCP_ARGUMENT_REQUIRED" },
      ],
    });
    expect(run).toEqual([]);
  });

  it("лишнее поле вложенного объекта — тоже отказ, с путём до поля", async () => {
    const lines = [{ title: "a", parts: [{ title: "b", color: "red" }] }];
    const { isError, content } = await tools.call("new_order", { customer: "c", lines }, caller);
    expect(isError).toBe(true);
    expect(JSON.parse(content[0].text).data).toEqual([
      { property: "lines.0.parts.0.color", message: "AOM_API:MCP_ARGUMENT_UNKNOWN" },
    ]);

    // the route takes one object where a list is declared, so the same check applies to it
    const single = { customer: "c", lines: { title: "a", color: "red" } };
    const refused = await tools.call("new_order", single, caller);
    expect(refused.isError).toBe(true);
    expect(JSON.parse(refused.content[0].text).data).toMatchObject([{ property: "lines.color" }]);
  });

  it("вложенное: пустое значение по anyOf проверяется, составная и открытая схемы — нет", async () => {
    const line = { type: "object" as const, properties: { title: { type: "string" as const } } };
    @Controller()
    class Loose {
      @Post("/")
      @RequestBody({
        schema: {
          type: "object",
          required: ["tags"],
          additionalProperties: true,
          properties: {
            tags: { type: "array", items: { type: "string" }, default: [] },
            maybe: { anyOf: [line, { type: "null" }] },
            mixed: { ...line, allOf: [{ type: "object" }] },
            open: { ...line, additionalProperties: true },
            either: {
              ...line,
              type: ["object", "array"],
              items: { type: "object", properties: {} },
            },
          },
        },
      })
      @MCPPoint()
      static async Make(@Body() body: { tags: string[] }) {
        body.tags.push("x");
        return body;
      }
    }
    const map = new McpTools([build(Loose)]);
    const more = { title: "a", more: 1 };
    const good = { maybe: null, mixed: more, open: more, either: { title: "a" }, other: 1 };
    for (const tags of [["x"], ["x"]]) {
      // the default of one call must not carry over to the next
      const { structuredContent } = await map.call("Loose_Make", good, {});
      expect(structuredContent).toEqual({ ...good, tags });
    }
    const { content } = await map.call("Loose_Make", { maybe: more }, {});
    expect(JSON.parse(content[0].text).data).toMatchObject([{ property: "maybe.more" }]);
    const listed = await map.call("Loose_Make", { maybe: [more] }, {});
    expect(JSON.parse(listed.content[0].text).data).toMatchObject([{ property: "maybe.0.more" }]);
  });

  it("тело проверяет сам маршрут", async () => {
    const good = { customer: "c", lines: [{ title: "a", parts: [{ title: "b" }] }] };
    const { structuredContent } = await tools.call("new_order", good, caller);
    expect(structuredContent).toEqual({ seen: { ...good, copies: 1 }, user: "from token" });

    const { isError, content } = await tools.call("new_order", { customer: 5 }, caller);
    expect(isError).toBe(true);
    expect(JSON.parse(content[0].text).status).toBe(400);
  });

  it("сбой и поток — код ошибки без подробностей", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const name of ["shop__Orders_Broken", "shop__Orders_Export"]) {
      const { isError, content } = await tools.call(name, {}, caller);
      expect(isError).toBe(true);
      expect(JSON.parse(content[0].text)).toEqual({ message: "AOM_API:SERVER_ERROR", status: 500 });
    }
    expect(exported!.destroyed).toBe(true);
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });

  it("свой инструмент: результат, текст, отказ, лишнее поле", async () => {
    expect((await tools.call("brief", { part: "a" }, caller)).structuredContent).toEqual({
      part: "a",
      id: "direct",
    });
    expect(await tools.call("brief", { part: "text" }, caller)).toEqual({
      content: [{ type: "text", text: "as text" }],
    });
    expect((await tools.call("brief", { part: "wrong" }, caller)).isError).toBe(true);
    expect((await tools.call("brief", { other: 1 }, caller)).isError).toBe(true);
  });

  it("имени нет в карте — исключение", async () => {
    await expect(tools.call("nope", {}, caller)).rejects.toMatchObject({ status: 404 });
  });
});

describe("api: протокол MCP", () => {
  it("вызов идёт через всю цепочку маршрута с положенным «кто вызывает»", async () => {
    const params = { name: "shop__Orders_Lines", arguments: { orderId: ORDER } };
    const { status, body } = await modern("tools/call", params);
    expect(status).toBe(200);
    expect(body).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: {
        resultType: "complete",
        structuredContent: { seen: { id: ORDER, limit: 10, from: "mcp" }, user: "bot" },
        _meta: { "io.modelcontextprotocol/serverInfo": { name: "shop", version: "1.2.3" } },
      },
    });
    expect(JSON.parse(body.result.content[0].text)).toEqual(body.result.structuredContent);
    expect(run).toEqual(["trace"]);
  });

  it("шаг-отказ перед эндпоинтом — isError с переведённым кодом, эндпоинт не запущен", async () => {
    const { status, body } = await modern("tools/call", { name: "shop__Orders_Closed" });
    expect(status).toBe(200);
    expect(body.result.isError).toBe(true);
    expect(JSON.parse(body.result.content[0].text)).toEqual({
      message: "The shop is closed",
      status: 403,
    });
    expect(run).toEqual([]);
  });

  it("скрытый инструмент неотличим от несуществующего и не исполняется", async () => {
    for (const name of ["shop__Orders_Secret", "no_such_tool"]) {
      const { status, body } = await modern("tools/call", { name });
      expect(status).toBe(200);
      expect(body.error).toEqual({ code: -32602, message: `Unknown tool: ${name}` });
    }
    expect(run).toEqual([]);
  });

  it("видимость зависит от того, кто вызывает", async () => {
    const admin = { authorization: "Bearer admin" };
    const cursor = Buffer.from("shop__Orders_Export").toString("base64url");
    const namesFor = async (headers = {}) => {
      const { body } = await modern("tools/list", { cursor }, headers);
      return body.result.tools.map(({ name }: McpTool) => name);
    };
    expect(await namesFor()).toEqual(["brief"]);
    expect(await namesFor(admin)).toEqual(["shop__Orders_Secret", "brief"]);

    const { body } = await modern("tools/call", { name: "shop__Orders_Secret" }, admin);
    expect(body.result.structuredContent).toEqual({});
    expect(run).toEqual(["secret"]);
  });

  it("перечень выдаётся страницами без скрытых; чужая метка — ошибка", async () => {
    const names: string[][] = [];
    let cursor: string | undefined;
    do {
      const { body } = await modern("tools/list", { cursor });
      expect(body.result).toMatchObject({ ttlMs: 0, cacheScope: "private" });
      expect(body.result.tools[0].settings).toBeUndefined();
      expect(body.result.tools[0].route).toBeUndefined();
      names.push(body.result.tools.map(({ name }: McpTool) => name));
      cursor = body.result.nextCursor;
    } while (cursor);
    expect(names.map(({ length }) => length)).toEqual([3, 3, 2]);
    expect(names.flat()).toEqual(
      tools.list.map(({ name }) => name).filter((name) => name !== "shop__Orders_Secret"),
    );

    for (const name of ["nope", "shop__Orders_Secret"]) {
      const foreign = Buffer.from(name).toString("base64url");
      const { body } = await modern("tools/list", { cursor: foreign });
      expect(body.error).toEqual({ code: -32602, message: "Unknown cursor" });
    }
  });

  it("server/discover называет обе редакции; неизвестный метод — 404", async () => {
    const { body } = await modern("server/discover");
    expect(body.result).toMatchObject({
      supportedVersions: [MCP_VERSION, MCP_HANDSHAKE_VERSION],
      capabilities: { tools: {} },
      instructions: "Ask for an order first",
    });
    const unknown = await modern("prompts/list");
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe(-32601);
    expect(unknown.body.id).toBe(1);
  });

  it("заголовки обязаны совпадать с телом, имя может быть в base64", async () => {
    const call = { name: "brief", arguments: { part: "a" } };
    const encoded = `=?base64?${Buffer.from("brief").toString("base64")}?=`;
    expect((await modern("tools/call", call, { "mcp-name": encoded })).status).toBe(200);

    const old = { ...META, "io.modelcontextprotocol/protocolVersion": MCP_HANDSHAKE_VERSION };
    expect((await modern("tools/call", { ...call, _meta: old })).body.error.code).toBe(-32020);

    for (const headers of [
      { "mcp-name": "other" },
      { "mcp-method": "tools/list" },
      { "mcp-protocol-version": MCP_HANDSHAKE_VERSION },
    ]) {
      const { status, body } = await modern("tools/call", call, headers);
      expect(status).toBe(400);
      expect(body.error.code).toBe(-32020);
    }
  });

  it("неизвестная редакция и неполный _meta — 400", async () => {
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    const other = await post(list, { "mcp-protocol-version": "1900-01-01" });
    expect(other.status).toBe(400);
    expect(other.body.error).toMatchObject({
      code: -32022,
      data: { supported: [MCP_VERSION, MCP_HANDSHAKE_VERSION], requested: "1900-01-01" },
    });

    const bare = await post(list, { "mcp-protocol-version": MCP_VERSION });
    expect(bare.status).toBe(400);
    expect(bare.body.error.code).toBe(-32602);
  });

  it("не JSON-RPC, пакет сообщений и неверный id — 400", async () => {
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    for (const message of [{}, [ping], { ...ping, id: null }, { ...ping, jsonrpc: "1.0" }]) {
      const { status, body } = await post(message);
      expect(status).toBe(400);
      expect(body.error.code).toBe(-32600);
    }
    expect((await post("{")).status).toBe(400);
  });

  it("уведомление — 202 без тела", async () => {
    const answer = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(answer).toEqual({ status: 202, body: undefined });

    const unknown = await post(
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { "mcp-protocol-version": "1900-01-01" },
    );
    expect(unknown.status).toBe(400);
    expect(unknown.body.error.code).toBe(-32022);

    const current = { "mcp-protocol-version": MCP_VERSION };
    const cancelled = { jsonrpc: "2.0", method: "notifications/cancelled" };
    expect((await post(cancelled, current)).status).toBe(202);
    const old = { "io.modelcontextprotocol/protocolVersion": MCP_HANDSHAKE_VERSION };
    const differs = await post({ ...cancelled, params: { _meta: old } }, current);
    expect(differs.status).toBe(400);
    expect(differs.body.error.code).toBe(-32020);
  });

  it("без пропуска — 401 раньше разбора тела; чужая страница — 403", async () => {
    expect((await post("{", { authorization: "" })).status).toBe(401);
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    expect((await post(ping, { origin: "https://evil.test" })).status).toBe(403);
    expect((await post(ping, { origin: "https://shop.test" })).status).toBe(200);
  });

  it("GET и DELETE — 405", async () => {
    for (const method of ["GET", "DELETE"]) {
      const response = await fetch(address, { method });
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST");
      const foreign = await fetch(address, { method, headers: { origin: "https://evil.test" } });
      expect(foreign.status).toBe(403);
    }
  });

  it("прежняя редакция: рукопожатие, ping, список только текстом, ошибки со статусом 200", async () => {
    const hello = await post({
      jsonrpc: "2.0",
      id: "a",
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {} },
    });
    expect(hello.body).toEqual({
      jsonrpc: "2.0",
      id: "a",
      result: {
        protocolVersion: MCP_HANDSHAKE_VERSION,
        serverInfo: { name: "shop", version: "1.2.3" },
        capabilities: { tools: {} },
        instructions: "Ask for an order first",
      },
    });
    expect((await legacy("ping")).body.result).toEqual({});

    const all = await legacy("tools/call", { name: "shop__Orders_All" });
    expect(all.body.result).toEqual({ content: [{ type: "text", text: '[{"title":"a"}]' }] });
    const fresh = await modern("tools/call", { name: "shop__Orders_All" });
    expect(fresh.body.result.structuredContent).toEqual([{ title: "a" }]);

    const unknown = await legacy("server/discover");
    expect(unknown.status).toBe(200);
    expect(unknown.body.error.code).toBe(-32601);
  });

  it("без своего `identify` вход закрыт", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    @Controller()
    class Open extends BaseMcpController {
      static readonly info = { name: "open", version: "1" };
    }
    Open.tools = tools;
    const open = new Server({ port: 0, url: "http://localhost" }, build(Open).router);
    await once(open.server, "listening");
    const { port } = open.server.address() as AddressInfo;
    const response = await fetch(`http://localhost:${port}/`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(response.status).toBe(500);
    await open.stop();
    log.mockRestore();
  });
});

describe("api: официальный клиент MCP", () => {
  for (const mode of ["legacy", "auto"] as const) {
    it(`подключается, читает все страницы и вызывает инструменты (${mode})`, async () => {
      const client = new Client({ name: "test", version: "1" }, { versionNegotiation: { mode } });
      await client.connect(
        new StreamableHTTPClientTransport(address, {
          requestInit: { headers: { authorization: "Bearer good" } },
        }),
      );
      expect(client.getNegotiatedProtocolVersion()).toBe(
        mode === "auto" ? MCP_VERSION : MCP_HANDSHAKE_VERSION,
      );
      const names: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor ? { cursor } : undefined);
        names.push(...page.tools.map(({ name }) => name));
        cursor = page.nextCursor;
      } while (cursor);
      expect(new Set(names).size).toBe(8);

      const lines = await client.callTool({
        name: "shop__Orders_Lines",
        arguments: { orderId: ORDER, limit: 2 },
      });
      expect(lines.structuredContent).toMatchObject({ user: "bot", seen: { limit: 2 } });

      const order = { customer: "c", lines: [{ title: "a", parts: [{ title: "b" }] }] };
      const created = await client.callTool({ name: "new_order", arguments: order });
      expect(created.structuredContent).toMatchObject({ seen: order });

      expect((await client.callTool({ name: "shop__Orders_All" })).isError).toBeFalsy();
      expect((await client.callTool({ name: "shop__Orders_Closed" })).isError).toBe(true);
      await expect(client.callTool({ name: "shop__Orders_Secret" })).rejects.toThrow(
        "Unknown tool",
      );
      await client.close();
    });
  }
});
