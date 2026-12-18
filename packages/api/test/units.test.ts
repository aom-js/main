import { describe, it, expect, vi } from "vitest";
import { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";
import {
  checkLocales,
  BodyBuilder,
  LockedResponse,
  FailedDependencyResponse,
  BaseAccessController,
  parseJsonBody,
  DEFAULT_BODY_LIMIT,
  BODY_UNREAD,
  PayloadTooLargeResponse,
  WrongDataResponse,
  BaseRootController,
  RouteElement,
  RoutesStructure,
  AomAccessCore,
  AomAccessMarkerElement,
} from "@aom-js/api";
import {
  Before,
  Bridge,
  Controller,
  Get,
  Marker,
  Middleware,
  Next,
  OpenApi,
  Router,
  This,
  UseMarker,
  WebSocketPoint,
  type AomRoute,
  type HttpContextValues,
} from "@aom-js/router";
import { ComponentSchema, PropertySchema } from "@aom-js/schemer";
// код ошибки не экспортируется из пакета (constants не входят в публичный API) - берём напрямую из src
import { API_ERROR_423_DATA_LOCKED } from "../src/constants/messages/errors";

const context = (): HttpContextValues => ({
  ctx: {}, req: {}, res: {}, body: {}, files: {}, query: {},
  params: {}, cookies: {}, headers: {}, session: {},
});

// подделка IncomingMessage: Readable с headers, ничего больше parseJsonBody не использует
function fakeRequest(
  headers: Record<string, string>,
  chunks: (string | Buffer)[],
): IncomingMessage {
  const stream = Readable.from(chunks, { objectMode: false });
  (stream as any).headers = headers;
  return stream as unknown as IncomingMessage;
}

describe("checkLocales", () => {
  it("сравнивает значения source с ключами target, а не имена экспортов", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    const source = { A: "PREFIX:A", B: "PREFIX:B" };
    const target = { "PREFIX:A": "перевод" }; // B без перевода
    checkLocales("hint", source, target);
    expect(spy).toHaveBeenCalledWith("locales difference hint", ["PREFIX:B"]);
    spy.mockRestore();
  });

  it("не шумит в консоль, когда все значения переведены", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    checkLocales("hint", { A: "PREFIX:A" }, { "PREFIX:A": "перевод" });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe("BodyBuilder.JSONSchema", () => {
  @ComponentSchema({ description: "тестовая схема" })
  class TestSchema {
    @PropertySchema.String({})
    foo!: string;
  }

  it("переданное описание побеждает static description", () => {
    class WithDescription extends BodyBuilder(TestSchema, "static desc") {}
    expect(WithDescription.JSONSchema("explicit desc").description).toBe("explicit desc");
  });

  it("без явного описания используется static description потомка", () => {
    class WithDescription extends BodyBuilder(TestSchema, "static desc") {}
    expect(WithDescription.JSONSchema().description).toBe("static desc");
  });

  it("ни то ни другое не задано - пустая строка, а не 'undefined'", () => {
    class NoDescription extends BodyBuilder(TestSchema) {}
    expect(NoDescription.JSONSchema().description).toBe("");
  });
});

describe("коды и описания 423/424", () => {
  it("код 423 без опечатки 432", () => {
    expect(API_ERROR_423_DATA_LOCKED).toBe("AOM_API:API_ERROR_423_DATA_LOCKED");
  });

  it("у LockedResponse и FailedDependencyResponse собственные описания вместо чужого ERROR_WRONG_DATA", () => {
    expect(LockedResponse.description).toBe("AOM_API:ERROR_DATA_LOCKED");
    expect(FailedDependencyResponse.description).toBe("AOM_API:ERROR_WRONG_DEPENDENCY");
  });
});

describe("BaseAccessController.CheckLayerPass", () => {
  class TestAccess extends BaseAccessController {
    static readonly MarkerName = "test-marker";
  }

  const targetFn = function OriginTarget() {};

  const cursor: any = {
    index: 0,
    origin: { _: { target: targetFn, property: "handler" } },
  };

  const extraCursor: any = {
    index: 1,
    $: { _: { target: targetFn, property: "handler" }, toString: () => "extra-ident" },
    origin: { toString: () => "origin-ident" },
  };

  const makeSelf = () =>
    ({ accessMap: { fullAccess: false, structure: {} }, activeAccessTypes: {} }) as any;

  it("точка доступа не найдена в маркере маршрута - без исключения", async () => {
    const route: any = {
      cursors: [extraCursor],
      markers: { "test-marker": { accessPoints: [] } },
    };
    const self = makeSelf();
    await expect(TestAccess.CheckLayerPass(cursor, route, self)).resolves.toBeUndefined();
    expect(self.layerPassed).toBe(false);
  });

  it("точка доступа найдена, но слой (extra) - нет - без исключения", async () => {
    const route: any = {
      cursors: [extraCursor],
      markers: {
        "test-marker": { accessPoints: [{ ident: "origin-ident", extra: [] }] },
      },
    };
    const self = makeSelf();
    await expect(TestAccess.CheckLayerPass(cursor, route, self)).resolves.toBeUndefined();
    expect(self.layerPassed).toBe(false);
  });
});

describe("BaseAccessController.generateAccessMap: moduleIdent", () => {
  class TestAccess extends BaseAccessController {}
  const grants = (moduleIdent?: string) => ({
    fullAccess: false,
    modulesAccess: [{ ...(moduleIdent ? { moduleIdent } : {}), elements: [{ ident: "P" }] }],
  });

  it("moduleIdent не задан - гранты не берутся, даже без ключа moduleIdent", () => {
    const access = new TestAccess();
    access.generateAccessMap(["a"], [grants() as never]);
    expect(access.accessMap.structure).toEqual({});
  });

  it("moduleIdent задан - берутся только гранты своего модуля", () => {
    const access = new TestAccess();
    access.moduleIdent = "m";
    access.generateAccessMap(["a"], [grants("m"), grants("n")]);
    expect(Object.keys(access.accessMap.structure)).toEqual(["P"]);
    const other = new TestAccess();
    other.moduleIdent = "m";
    other.generateAccessMap(["a"], [grants("n")]);
    expect(other.accessMap.structure).toEqual({});
  });
});

describe("BaseAccessController.generateAccessMap: extra точки — объединение", () => {
  class TestAccess extends BaseAccessController {}
  const P = (extra?: string[] | null) => ({ ident: "P", ...(extra === undefined ? {} : { extra }) });
  const role = (...elements: object[]) => ({
    fullAccess: false,
    modulesAccess: [{ moduleIdent: "m", elements }],
  });
  const mapOf = (roles: object[]) => {
    const access = new TestAccess();
    access.moduleIdent = "m";
    access.generateAccessMap(["a"], roles as never);
    return access.accessMap.structure;
  };

  it.each([
    ["разные слои", [P(["X"]), P(["Y"])], ["X", "Y"]],
    ["обратный порядок", [P(["Y"]), P(["X"])], ["Y", "X"]],
    ["разная длина", [P(["X", "Z"]), P(["Y"])], ["X", "Z", "Y"]],
    ["три роли", [P(["X"]), P(["Y"]), P(["Z"])], ["X", "Y", "Z"]],
    ["повтор слоя", [P(["X"]), P(["X"])], ["X"]],
    ["у второй пусто", [P(["X"]), P([])], ["X"]],
    ["у первой пусто", [P([]), P(["X"])], ["X"]],
    ["у второй нет extra", [P(["X"]), P()], ["X"]],
    ["у первой нет extra", [P(), P(["X"])], ["X"]],
    ["у второй null", [P(["X"]), P(null)], ["X"]],
    ["у первой null", [P(null), P(["X"])], ["X"]],
  ])("роли: %s", (_name, elements, expected) => {
    expect(mapOf(elements.map((element) => role(element))).P.extra).toEqual(expected);
  });

  it("точка дважды внутри одной роли - слои обеих записей", () => {
    expect(mapOf([role(P(["X"]), P(["Y"]))]).P.extra).toEqual(["X", "Y"]);
  });

  it("две записи одного модуля внутри роли - слои обеих", () => {
    const entry = (extra: string[]) => ({ moduleIdent: "m", elements: [P(extra)] });
    const roles = [{ fullAccess: false, modulesAccess: [entry(["X"]), entry(["Y"])] }];
    expect(mapOf(roles).P.extra).toEqual(["X", "Y"]);
  });

  it("ни у одной роли нет extra - точка выдана, слоёв нет", () => {
    expect(mapOf([role(P()), role(P())])).toEqual({ P: { ident: "P" } });
  });

  it("сборка карты не меняет роли", () => {
    const roles = [role(P(["X"])), role(P(["Y"])), role(P(["Z"]))];
    const before = structuredClone(roles);
    mapOf(roles);
    expect(roles).toEqual(before);
  });

  it.each([
    ["запись модуля без elements", { moduleIdent: "m" }],
    ["elements: null", { moduleIdent: "m", elements: null }],
    ["пустой элемент", { moduleIdent: "m", elements: [null] }],
  ])("повреждённая роль не роняет запрос: %s", (_name, broken) => {
    const roles = [{ fullAccess: false, modulesAccess: [broken] }, role(P(["X"]))];
    expect(mapOf(roles).P.extra).toEqual(["X"]);
  });

  it("ident __proto__ из роли не засоряет Object.prototype", () => {
    mapOf([JSON.parse('{"modulesAccess":[{"moduleIdent":"m","elements":[{"ident":"__proto__","polluted":true}]}]}')]);
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });
});

describe("BaseAccessController: экстра-слой на настоящем роутере", () => {
  // роли и типы запроса — до вызова маршрута; шаг Setup строит из них карту
  let types: string[] = [];
  let roles: object[] = [];

  class TestCore extends AomAccessCore {}
  @Controller()
  class TestAccess extends BaseAccessController {
    static readonly MarkerName = "test-access";
    static readonly AllowedAccessTypes = ["a", "b"];
    static readonly AccessMarker = AomAccessMarkerElement;
    static readonly AccessCore = TestCore;
  }

  @Controller()
  class Layers {
    @Middleware()
    @TestAccess.SetExtraAccess("a")
    static async Layer() {}
  }

  @Controller()
  @Before(Root.Setup)
  class Root {
    @Middleware()
    static async Setup(@This(TestAccess) access: TestAccess) {
      access.enabled = true;
      access.moduleIdent = "m";
      access.generateAccessMap(types, roles as never);
    }

    @Get("/x")
    @TestAccess.ExtraAccess(Layers.Layer)
    @TestAccess.TypesRequired("a", "b")
    static async X(@This(TestAccess) access: TestAccess) {
      return { layerPassed: access.layerPassed };
    }
  }

  const route = new Router(Root, new OpenApi({ title: "t", version: "1" })).routeOf(
    Root.X,
  );
  const grant = (extra?: string[]) => ({
    fullAccess: false,
    modulesAccess: [{ moduleIdent: "m", elements: [{ ident: "Root_X", ...(extra ? { extra } : {}) }] }],
  });
  const layerOf = async (requestTypes: string[], requestRoles: object[]) => {
    types = requestTypes;
    roles = requestRoles;
    return ((await route.apply(context())) as { layerPassed: boolean }).layerPassed;
  };

  it("маркер точки хранит слой с типами слоя", () => {
    expect(route.markers["test-access"].accessPoints).toEqual([
      expect.objectContaining({ ident: "Root_X", extra: [expect.objectContaining({ ident: "Layers_Layer", accessTypes: ["a"] })] }),
    ]);
  });

  it("грант точки со слоем - слой пройден", async () => {
    expect(await layerOf(["a"], [grant(["Layers_Layer"])])).toBe(true);
  });

  it("грант точки без extra - слой не пройден, без исключения", async () => {
    expect(await layerOf(["a"], [grant()])).toBe(false);
  });

  it("слой есть только у одной роли, у другой иной слой - пройден при любом порядке", async () => {
    const granted = grant(["Layers_Layer"]);
    const other = grant(["Layers_Other"]);
    expect(await layerOf(["a"], [granted, other])).toBe(true);
    expect(await layerOf(["a"], [other, granted])).toBe(true);
  });

  it("fullAccess - слой пройден", async () => {
    expect(await layerOf(["a"], [{ fullAccess: true, modulesAccess: [] }])).toBe(true);
  });

  it("проверяемые типы вне типов слоя - гейт пройден, слой нет", async () => {
    expect(await layerOf(["b"], [grant(["Layers_Layer"])])).toBe(false);
  });
});

describe("parseJsonBody", () => {
  it("Content-Length больше лимита - отказ до чтения потока", async () => {
    const req = fakeRequest({ "content-type": "application/json", "content-length": "1000" }, []);
    await expect(parseJsonBody(req, { limit: 10 })).rejects.toBeInstanceOf(PayloadTooLargeResponse);
    // поток не тронут - ни одного слушателя на нём нет
    expect(req.listenerCount("data")).toBe(0);
  });

  it("превышение обнаружено по ходу чтения - помечено BODY_UNREAD", async () => {
    const req = fakeRequest({ "content-type": "application/json" }, ["12345678"]);
    const err: any = await parseJsonBody(req, { limit: 5 }).catch((e) => e);
    expect(err).toBeInstanceOf(PayloadTooLargeResponse);
    expect(Reflect.get(err, BODY_UNREAD)).toBe(true);
  });

  it("limit: 0 - без ограничения", async () => {
    const req = fakeRequest({ "content-type": "application/json", "content-length": "999999999" }, [
      JSON.stringify({ a: 1 }),
    ]);
    await expect(parseJsonBody(req, { limit: 0 })).resolves.toEqual({ a: 1 });
  });

  it("не-JSON content-type - {} и поток не тронут", async () => {
    const req = fakeRequest({ "content-type": "multipart/form-data" }, ["не должно читаться"]);
    await expect(parseJsonBody(req)).resolves.toEqual({});
    expect(req.listenerCount("data")).toBe(0);
  });

  it("пустое тело - {}", async () => {
    const req = fakeRequest({ "content-type": "application/json" }, []);
    await expect(parseJsonBody(req)).resolves.toEqual({});
  });

  it("битый JSON - WrongDataResponse (400)", async () => {
    const req = fakeRequest({ "content-type": "application/json" }, ["{не json"]);
    const err: any = await parseJsonBody(req).catch((e) => e);
    expect(err).toBeInstanceOf(WrongDataResponse);
    expect(err.status).toBe(400);
  });

  it("DEFAULT_BODY_LIMIT - 1 МиБ", () => {
    expect(DEFAULT_BODY_LIMIT).toBe(1_048_576);
  });
});

describe("BaseRootController.Index: копия маршрутов на запрос", () => {
  it("шаг перед Index сужает копию своего запроса, а не общий роутер", async () => {
    @Controller()
    class Root extends BaseRootController {
      static readonly RoutesStructure = RoutesStructure;
      static readonly RouteElement = RouteElement;
      readonly ident = "test";
      markersToRoute() {}
    }

    @Controller()
    class Narrow {
      @Get("/narrow")
      @Next(Root.Index)
      static async Index(@This(Root) root: Root) {
        root.routes = root.routes.filter((route) => route.path !== "/narrow");
      }
    }

    @Controller()
    @Bridge("/", Root)
    @Bridge("/", Narrow)
    class App {}

    const router = new Router(App, new OpenApi({ title: "t", version: "1" }));
    const listed = async (endpoint: typeof Root.Index | typeof Narrow.Index) => {
      const route = router.routeOf(endpoint);
      const result = (await route.apply(context())) as RoutesStructure<RouteElement>;
      return result.routes.map((element) => element.path);
    };

    expect(await listed(Narrow.Index)).not.toContain("/narrow");
    // роутер один на все запросы: сужение одного запроса не должно в нём остаться
    expect(router.routes.map((route) => route.path)).toContain("/narrow");
    expect(await listed(Root.Index)).toContain("/narrow");
  });

  it("карта включает сокеты: путь, идентификатор, метод sockets и маркеры", async () => {
    class MarkedElement extends RouteElement {
      marks?: string[];
    }
    @Controller()
    class Root extends BaseRootController {
      static readonly RoutesStructure = RoutesStructure;
      static readonly RouteElement = MarkedElement;
      readonly ident = "test";
      markersToRoute(element: MarkedElement, markers: Record<string, unknown>) {
        element.marks = Object.keys(markers);
      }
    }

    @Controller()
    class Live {
      @Marker()
      static Gate(route: AomRoute) {
        route.markers.gate = true;
      }

      @WebSocketPoint("/live")
      @UseMarker(Live.Gate)
      static async Connect() {}
    }

    @Controller()
    @Bridge("/", Root)
    @Bridge("/", Live)
    class App {}

    const docs = new OpenApi({ title: "t", version: "1" });
    const router = new Router(App, docs);
    const { routes } = (await router.routeOf(Root.Index).apply(context())) as RoutesStructure<MarkedElement>;

    expect(routes.find((element) => element.path === "/live")).toEqual({
      method: "sockets",
      path: "/live",
      operationId: "Live_Connect",
      marks: ["gate"],
    });

    // имя операции в карте и в OpenAPI — одно и то же, побуквенно
    const described = [...JSON.stringify(docs).matchAll(/"operationId":"([^"]+)"/g)].map(([, name]) => name);
    expect(routes.map(({ operationId }) => operationId).sort()).toEqual(described.sort());
  });
});
