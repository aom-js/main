import { describe, it, expect } from "vitest";
import {
  Controller, Get, Post, Router, OpenApi,
  Title, Description, Responses, RequestBody, PathParameters, Security,
  Params, Body, UseTag, Middleware, Before, ThisRef, MergeNextTags, IgnoreNextTags, WebSocketPoint,
} from "@aom-js/router";
import { ComponentSchema, PropertySchema } from "@aom-js/schemer";
import type { ClassType } from "@aom-js/core";

@ComponentSchema()
class ItemDto {
  @PropertySchema.String({})
  title!: string;
}

describe("router: генерация OpenAPI", () => {
  const build = () => {
    @Controller()
    class Shop {
      @Get("/items")
      @Title("Список")
      @Description("Все позиции")
      @Responses({ status: 200, schema: ItemDto, description: "ok", isArray: true })
      static async list() {
        return [];
      }

      @Post("/items")
      @RequestBody({ schema: ItemDto })
      @Responses({ status: 201, schema: ItemDto, description: "created" })
      @Security({ type: "http", scheme: "bearer" })
      static async create(@Body() body: unknown) {
        return body;
      }

      @Get("/item/item_id")
      @PathParameters({ item_id: { name: "id", schema: { type: "string" } } })
      static async one(@Params("id") id: string) {
        return { id };
      }
    }

    const docs = new OpenApi({ title: "t", version: "1" });
    new Router(Shop, docs);
    return docs.toJSON();
  };

  it("операции получают operationId, summary и description", () => {
    const json = build();
    expect(json.paths["/items"].get).toMatchObject({
      operationId: "Shop_list",
      summary: "Список",
      description: "Все позиции",
    });
  });

  it("Responses с компонентной схемой дают $ref и массивную обертку", () => {
    const json = build();
    const schema = json.paths["/items"].get.responses["200"].content["application/json"].schema;
    expect(schema).toEqual({ type: "array", items: { $ref: "#/components/schemas/ItemDto" } });
  });

  it("компонент попадает в components.schemas один раз", () => {
    const json = build();
    expect(json.components.schemas.ItemDto).toMatchObject({
      properties: { title: { type: "string" } },
    });
  });

  it("RequestBody рендерится с $ref", () => {
    const json = build();
    expect(json.paths["/items"].post.requestBody.content["application/json"].schema).toEqual({
      $ref: "#/components/schemas/ItemDto",
    });
  });

  it("PathParameters заменяют сегмент пути на {name} и добавляют параметр", () => {
    const json = build();
    const operation = json.paths["/item/{id}"].get;
    expect(operation).toBeDefined();
    expect(operation.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "id", in: "path", required: true }),
      ]),
    );
  });

  it("Security регистрирует схему безопасности и привязывает её к операции", () => {
    const json = build();
    expect(json.paths["/items"].post.security).toEqual([{ Shop: [] }]);
    expect(json.components.securitySchemes.Shop).toMatchObject({ scheme: "bearer" });
  });

  it("конструктор принимает только info; версию, теги, пути и компоненты пишет генератор", () => {
    class Catalog {}

    @Controller()
    class Generated {
      @Get("/items")
      @UseTag(Catalog)
      @Responses({ status: 200, schema: ItemDto, description: "ok" })
      static async list() {
        return [];
      }
    }

    const info = { title: "t", version: "1", description: "d" };
    const docs = new OpenApi(info);
    new Router(Generated, docs);
    const json = docs.toJSON();

    expect(json.openapi).toBe(OpenApi.version);
    expect(json.info).toEqual(info);
    expect(Object.keys(json).sort()).toEqual(["components", "info", "openapi", "paths", "tags"]);
    expect(json.tags).toEqual([{ name: "Catalog" }]);
    expect(Object.keys(json.paths)).toEqual(["/items"]);
    expect(json.paths["/items"].get.operationId).toBe("Generated_list");
    expect(json.components.schemas.ItemDto).toMatchObject({
      properties: { title: { type: "string" } },
    });
  });
});

describe("router: поток событий в @Responses (events → itemSchema)", () => {
  @ComponentSchema()
  class UnreadEvent {
    @PropertySchema.Number({})
    total!: number;
  }

  @ComponentSchema()
  class NoticeEvent {
    @PropertySchema.String({})
    text!: string;
  }

  // один вариант: data — JSON конверта { type, [type]: значение }
  const item = (events: Record<string, string>) => ({
    type: "object",
    required: ["data"],
    properties: {
      data: {
        type: "string",
        contentMediaType: "application/json",
        contentSchema: {
          type: "object",
          required: ["type"],
          properties: {
            type: { enum: Object.keys(events) },
            ...Object.fromEntries(
              Object.entries(events).map(([name, ref]) => [name, { $ref: `#/components/schemas/${ref}` }]),
            ),
          },
        },
      },
      id: { type: "string" },
      retry: { type: "integer" },
    },
  });

  const docsOf = (root: ClassType) => {
    const docs = new OpenApi({ title: "t", version: "1" });
    new Router(root, docs);
    return docs.toJSON();
  };

  // OpenAPI 3.2, 4.14 Media Type Object: у потокового типа `schema` описывает всё содержимое как
  // массив элементов, `itemSchema` — один элемент
  it("два события: itemSchema — один вариант с конвертом (type — enum ключей, по свойству на ключ), тело — массив событий, классы в components", () => {
    @Controller()
    class Stream {
      @Get("/events")
      @Responses({
        status: 200,
        description: "поток",
        events: { unread: UnreadEvent, notice: NoticeEvent },
      })
      static async connect() {}
    }

    const json = docsOf(Stream);
    expect(json.paths["/events"].get.responses["200"]).toEqual({
      description: "поток",
      content: {
        "text/event-stream": {
          schema: {
            type: "array",
            items: item({ unread: "UnreadEvent", notice: "NoticeEvent" }),
          },
          itemSchema: item({ unread: "UnreadEvent", notice: "NoticeEvent" }),
        },
      },
    });
    expect(Object.keys(json.components.schemas)).toEqual(
      expect.arrayContaining(["UnreadEvent", "NoticeEvent"]),
    );
  });

  it("ThisRef в events разрешается на классе шага-наследника", () => {
    @Controller()
    class Base {
      static Event: ClassType = UnreadEvent;

      @Middleware()
      @Responses({
        status: 200,
        description: "поток",
        events: { tick: ThisRef(({ Event }: typeof Base) => Event) },
      })
      static async Describe() {}
    }

    @Controller()
    class Child extends Base {
      static Event = NoticeEvent;

      @Get("/child")
      @Before(Child.Describe)
      static async connect() {}
    }

    const json = docsOf(Child);
    const media = json.paths["/child"].get.responses["200"].content["text/event-stream"];
    expect(media.itemSchema).toEqual(item({ tick: "NoticeEvent" }));
  });

  it("пустой events и ключ type (занят типом конверта) — ошибка при построении маршрута", () => {
    @Controller()
    class Empty {
      @Get("/e")
      @Responses({ status: 200, description: "поток", events: {} })
      static async connect() {}
    }

    @Controller()
    class Broken {
      @Get("/b")
      @Responses({ status: 200, description: "поток", events: { type: UnreadEvent } })
      static async connect() {}
    }

    expect(() => docsOf(Empty)).toThrow("RESPONSE_EVENTS_DEFINE_ERROR");
    expect(() => docsOf(Broken)).toThrow("RESPONSE_EVENTS_DEFINE_ERROR");
  });

  it("свой contentType потока сохраняется; обычный ответ без events — как раньше", () => {
    @Controller()
    class Mixed {
      @Get("/custom")
      @Responses({
        status: 200,
        description: "поток",
        contentType: "text/x-events",
        events: { unread: UnreadEvent },
      })
      static async custom() {}

      @Get("/plain")
      @Responses({ status: 200, description: "ok", schema: UnreadEvent })
      static async plain() {}
    }

    const json = docsOf(Mixed);
    expect(Object.keys(json.paths["/custom"].get.responses["200"].content)).toEqual([
      "text/x-events",
    ]);
    expect(json.paths["/plain"].get.responses["200"]).toEqual({
      description: "ok",
      content: { "application/json": { schema: { $ref: "#/components/schemas/UnreadEvent" } } },
    });
  });
});

describe("router: ответы одного статуса сливаются по типу содержимого", () => {
  const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  const file = { type: "string", format: "binary" };

  @ComponentSchema()
  class Table {
    @PropertySchema.String({})
    title!: string;
  }

  @ComponentSchema()
  class Other {
    @PropertySchema.Number({})
    total!: number;
  }

  const docsOf = (root: ClassType) => {
    const docs = new OpenApi({ title: "t", version: "1" });
    new Router(root, docs);
    return docs.toJSON();
  };

  it("один статус — несколько типов содержимого: JSON и файлы рядом", () => {
    @Controller()
    class Reports {
      @Get("/report")
      @Responses(
        { status: 200, description: "Сводка", schema: Table },
        { status: 200, description: "Сводка файлом", contentType: "text/csv", schema: file },
        { status: 200, description: "Сводка файлом", contentType: XLSX, schema: file },
      )
      static async report() {}
    }

    const ok = docsOf(Reports).paths["/report"].get.responses["200"];
    expect(Object.keys(ok.content)).toEqual(["application/json", "text/csv", XLSX]);
    expect(ok.content["application/json"].schema).toEqual({ $ref: "#/components/schemas/Table" });
    expect(ok.content["text/csv"].schema).toEqual(file);
    expect(ok.description).toBe("Сводка");
  });

  it("тот же тип у посредника и конечной точки — последний заменяет запись и описание; другие статусы на месте", () => {
    class Steps {
      @Middleware()
      @Responses(
        { status: 200, description: "A", schema: Table },
        { status: 401, description: "нет доступа", schema: Other },
      )
      static async guard() {}
    }

    @Controller()
    class Chain {
      @Get("/one")
      @Before(Steps.guard)
      @Responses({ status: 200, description: "B", schema: Other })
      static async one() {}
    }

    const responses = docsOf(Chain).paths["/one"].get.responses;
    expect(responses["200"]).toEqual({
      description: "B",
      content: { "application/json": { schema: { $ref: "#/components/schemas/Other" } } },
    });
    expect(responses["401"].description).toBe("нет доступа");
  });

  it("между шагами цепочки: другой тип добавляется, повтор типа заменяет только себя и описание", () => {
    class Steps {
      @Middleware()
      @Responses({ status: 200, description: "A", schema: Table })
      static async guard() {}
    }

    @Controller()
    class Chain {
      @Get("/file")
      @Before(Steps.guard)
      @Responses({ status: 200, description: "B", contentType: "text/csv", schema: file })
      static async file() {}

      @Get("/again")
      @Before(Steps.guard)
      @Responses(
        { status: 200, description: "B", contentType: "text/csv", schema: file },
        { status: 200, description: "C", schema: Other },
      )
      static async again() {}
    }

    const paths = docsOf(Chain).paths;
    expect(paths["/file"].get.responses["200"]).toEqual({
      description: "A",
      content: {
        "application/json": { schema: { $ref: "#/components/schemas/Table" } },
        "text/csv": { schema: file },
      },
    });
    expect(paths["/again"].get.responses["200"]).toEqual({
      description: "C",
      content: {
        "application/json": { schema: { $ref: "#/components/schemas/Other" } },
        "text/csv": { schema: file },
      },
    });
  });

  it("isArray оборачивает только свой тип содержимого", () => {
    @Controller()
    class List {
      @Get("/list")
      @Responses(
        { status: 200, description: "список", schema: Table, isArray: true },
        { status: 200, description: "файлом", contentType: "text/csv", schema: file },
      )
      static async list() {}
    }

    const { content } = docsOf(List).paths["/list"].get.responses["200"];
    expect(content["application/json"].schema).toEqual({
      type: "array",
      items: { $ref: "#/components/schemas/Table" },
    });
    expect(content["text/csv"].schema).toEqual(file);
  });

  it("два потока одного статуса и типа — последний заменяет, itemSchema последнего", () => {
    @Controller()
    class Streams {
      @Get("/s")
      @Responses(
        { status: 200, description: "первый", events: { a: Table } },
        { status: 200, description: "второй", events: { b: Other } },
      )
      static async s() {}
    }

    const ok = docsOf(Streams).paths["/s"].get.responses["200"];
    expect(Object.keys(ok.content)).toEqual(["text/event-stream"]);
    expect(ok.description).toBe("второй");
    expect(ok.content["text/event-stream"].itemSchema.properties.data.contentSchema.properties.type)
      .toEqual({ enum: ["b"] });
  });
});

describe("router: путь и теги операции в OpenAPI", () => {
  const docsOf = (root: ClassType) => {
    const docs = new OpenApi({ title: "t", version: "1" });
    new Router(root, docs);
    return docs.toJSON();
  };

  it("PathParameters подменяют сегмент целиком, а не первое вхождение текста ключа", () => {
    @Controller()
    class Nested {
      @Get("/:id2/sub/:id")
      @PathParameters(
        { ":id": { name: "id", schema: { type: "string" } } },
        { ":id2": { name: "parent", schema: { type: "string" } } },
      )
      static async one() {}
    }

    expect(Object.keys(docsOf(Nested).paths)).toEqual(["/{parent}/sub/{id}"]);
  });

  it("PathParameters подменяют ключ и внутри сегмента: id-:countryId(шаблон)", () => {
    const key = ":countryId([0-9a-f-]{36})";
    @Controller()
    class Locales {
      @Get(`/countries/id-${key}/locales`)
      @PathParameters({ [key]: { name: "countryId", schema: { type: "string" } } })
      static async list() {}
    }

    expect(Object.keys(docsOf(Locales).paths)).toEqual(["/countries/id-{countryId}/locales"]);
  });

  it("правило тегов действует и на шаге без своего @UseTag", () => {
    @Title("Section")
    class SectionTag {}

    @Title("Items")
    class ItemsTag {}

    class Steps {
      @Middleware()
      @UseTag(SectionTag)
      static async section() {}

      @Middleware()
      @MergeNextTags()
      static async merge() {}

      @Middleware()
      @IgnoreNextTags()
      static async ignore() {}
    }

    @Controller()
    @Before(Steps.section, Steps.merge)
    class Merged {
      @Get("/merged")
      @UseTag(ItemsTag)
      static async list() {}
    }

    @Controller()
    @Before(Steps.section, Steps.ignore)
    class Ignored {
      @Get("/ignored")
      @UseTag(ItemsTag)
      static async list() {}
    }

    expect(docsOf(Merged).paths["/merged"].get.tags).toEqual(["Section > Items"]);
    expect(docsOf(Ignored).paths["/ignored"].get.tags).toEqual(["Section"]);
  });

  it("схема, разрешённая в undefined, — ошибка сборки с адресом шага и видом схемы", () => {
    // базовый шаг читает схему со статики потомка; потомок её не задал
    class EntityBase {
      static entity?: ClassType;

      @Middleware()
      @Responses({
        status: 200,
        description: "ok",
        schema: ThisRef(({ entity }: typeof EntityBase) => entity),
      })
      static async Data() {}
    }

    @Controller()
    @Before(EntityBase.Data)
    class NoEntity extends EntityBase {
      @Get("/none")
      static async list() {}
    }
    expect(() => docsOf(NoEntity)).toThrow(
      "OPENAPI_SCHEMA_UNDEFINED_ERROR: response of NoEntity.Data",
    );

    @Controller()
    class NoBody {
      @Post("/body")
      @RequestBody({ schema: undefined as never })
      static async create() {}
    }
    expect(() => docsOf(NoBody)).toThrow("OPENAPI_SCHEMA_UNDEFINED_ERROR: body of NoBody.create");

    @Controller()
    class NoParam {
      @Get("/:id")
      @PathParameters({ ":id": { name: "id", schema: undefined as never } })
      static async one() {}
    }
    expect(() => docsOf(NoParam)).toThrow(
      "OPENAPI_SCHEMA_UNDEFINED_ERROR: parameter id of NoParam.one",
    );
  });
});

describe("router: nullable в документе — по объявленной версии OpenAPI", () => {
  it("слова nullable в документе нет: null уходит в type и в anyOf", () => {
    @ComponentSchema()
    class Owner {
      @PropertySchema.String({ nullable: true })
      name!: string | null;
    }
    @ComponentSchema()
    class Pet {
      @PropertySchema.Type({ value: () => Owner, nullable: true })
      owner!: Owner | null;
    }
    @Controller()
    class Pets {
      @Get("/pets")
      @Responses({ status: 200, schema: Pet, description: "ok" })
      static async list() {}
    }
    const docs = new OpenApi({ title: "t", version: "1" });
    new Router(Pets, docs);
    const json = docs.toJSON();

    expect(JSON.stringify(json)).not.toContain("nullable");
    expect(json.components!.schemas!.Owner).toMatchObject({
      properties: { name: { type: ["string", "null"] } },
    });
    expect(json.components!.schemas!.Pet).toMatchObject({
      properties: { owner: { anyOf: [{ $ref: "#/components/schemas/Owner" }, { type: "null" }] } },
    });
  });
});

describe("router: сокеты в документе — раздел x-websockets", () => {
  it("операция сокета: идентификатор, параметры пути, кадры от сервера и от клиента", () => {
    @Controller()
    class Rooms {
      @WebSocketPoint("/rooms/room_id")
      @Title("Сигналы комнаты")
      @PathParameters({ room_id: { name: "id", schema: { type: "string" } } })
      @Responses({
        status: 101,
        description: "Сигнал: перечитать",
        contentType: "text/plain",
        schema: { type: "string", enum: ["refresh"] },
      })
      @RequestBody({ schema: ItemDto })
      static async Connect() {}

      @Get("/rooms")
      static async list() {}
    }
    const docs = new OpenApi({ title: "t", version: "1" });
    new Router(Rooms, docs);
    const json = docs.toJSON() as ReturnType<OpenApi["toJSON"]> & {
      "x-websockets": Record<string, unknown>;
    };

    expect(json["x-websockets"]).toEqual({
      "/rooms/{id}": {
        operationId: "Rooms_Connect",
        summary: "Сигналы комнаты",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
        security: [],
        responses: {
          101: {
            description: "Сигнал: перечитать",
            content: { "text/plain": { schema: { type: "string", enum: ["refresh"] } } },
          },
        },
        requestBody: {
          content: { "application/json": { schema: { $ref: "#/components/schemas/ItemDto" } } },
        },
      },
    });
    // в paths сокета нет: метода для него в OpenAPI не существует
    expect(Object.keys(json.paths)).toEqual(["/rooms"]);
  });

  it("без сокетов раздела нет", () => {
    @Controller()
    class Plain {
      @Get("/plain")
      static async list() {}
    }
    const docs = new OpenApi({ title: "t", version: "1" });
    new Router(Plain, docs);
    expect(docs.toJSON()).not.toHaveProperty("x-websockets");
  });
});

describe("router: метод одновременно маршрут и сокет", () => {
  it("операция маршрута остаётся в paths, сокета — в x-websockets", () => {
    @Controller()
    class Both {
      @WebSocketPoint("/live")
      @Get("/poll")
      static async Feed() {}
    }
    const docs = new OpenApi({ title: "t", version: "1" });
    new Router(Both, docs);
    const json = docs.toJSON() as ReturnType<OpenApi["toJSON"]> & {
      "x-websockets": Record<string, unknown>;
    };
    expect(Object.keys(json.paths)).toEqual(["/poll"]);
    expect(Object.keys(json["x-websockets"])).toEqual(["/live"]);
  });
});
