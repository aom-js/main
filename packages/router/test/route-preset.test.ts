import { describe, it, expect } from "vitest";
import {
  Before,
  Controller,
  Get,
  Middleware,
  OnInstance,
  OpenApi,
  Router,
  State,
  This,
  type HttpContextValues,
} from "@aom-js/router";

const values = (): HttpContextValues => ({
  ctx: {},
  req: {},
  res: {},
  body: {},
  files: {},
  query: {},
  params: {},
  cookies: {},
  headers: {},
  session: {},
});

const routerOf = (root: new () => object) =>
  new Router(root, new OpenApi({ title: "preset", version: "1" }));

describe("AomRoute.apply: заранее положенные объекты", () => {
  it("шаг получает объект через @This и @State, конструктор и хуки не вызываются", async () => {
    const calls: string[] = [];

    @Controller()
    class Caller {
      name = "created";

      constructor() {
        calls.push("constructor");
      }

      @OnInstance()
      static async check() {
        calls.push("hook");
      }

      @Middleware()
      static async Required(@This() self: Caller) {
        calls.push(`step ${self.name}`);
      }
    }

    @Controller()
    class Api {
      @Get("/who")
      @Before(Caller.Required)
      static async who(@This(Caller) own: Caller, @State(Caller) state: Caller) {
        return { own, state };
      }
    }

    const route = routerOf(Api).routeOf(Api.who);
    const preset: Caller = Object.assign(Object.create(Caller.prototype), { name: "preset" });

    const result = await route.apply(values(), { preset: [[Caller, preset]] });
    expect(result.own).toBe(preset);
    expect(result.state).toBe(preset);
    // собственный шаг класса исполняется: отменяется только создание
    expect(calls).toEqual(["step preset"]);

    // следующий запрос того же маршрута прошлых объектов не видит
    calls.length = 0;
    expect((await route.apply(values())).own.name).toBe("created");
    expect(calls).toEqual(["constructor", "hook", "step created"]);
  });

  it("@State неположенного класса - undefined, класс не создаётся", async () => {
    let created = 0;
    class BotCall {
      constructor() {
        created++;
      }
    }

    @Controller()
    class Api {
      @Get("/state")
      static async state(@State(BotCall) call?: BotCall) {
        return { bot: call !== undefined };
      }
    }

    const route = routerOf(Api).routeOf(Api.state);
    expect(await route.apply(values())).toEqual({ bot: false });
    expect(created).toBe(0);
    expect(await route.apply(values(), { preset: [[BotCall, new BotCall()]] })).toEqual({
      bot: true,
    });
  });

  it("объект достаётся и конструктору другого класса, зависимости самого объекта не создаются", async () => {
    let connections = 0;
    @Controller()
    class Connection {
      constructor() {
        connections++;
      }
    }
    @Controller()
    class User {
      constructor(@This(Connection) public connection: Connection) {}
    }
    @Controller()
    class Access {
      constructor(@This(User) public user: User) {}
    }
    @Controller()
    class Api {
      @Get("/access")
      static async access(@This(Access) access: Access) {
        return access;
      }
    }

    const user = new User({} as Connection);
    const access = await routerOf(Api)
      .routeOf(Api.access)
      .apply(values(), { preset: [[User, user]] });
    expect(access.user).toBe(user);
    expect(connections).toBe(0);
  });

  it("класс ищется точно: объект предка не подставляется вместо потомка", async () => {
    @Controller()
    class Base {
      from = "created";
    }
    @Controller()
    class Child extends Base {}
    @Controller()
    class Api {
      @Get("/child")
      static async child(@This(Child) child: Child) {
        return child.from;
      }
    }

    const base = Object.assign(new Base(), { from: "preset" });
    const route = routerOf(Api).routeOf(Api.child);
    expect(await route.apply(values(), { preset: [[Base, base]] })).toBe("created");
  });
});
