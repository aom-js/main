import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { PassThrough, Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { buffer, text } from "node:stream/consumers";
import {
  Before,
  Body,
  Controller,
  Cookies,
  Ctx,
  Get,
  Headers,
  Middleware,
  OnInstance,
  OpenApi,
  Params,
  Post,
  Query,
  Router,
  State,
  This,
  type HandlerFunction,
} from "@aom-js/router";
import {
  AccessDenyResponse,
  BodyOptions,
  ErrorMessage,
  I18nizer,
  Logger,
  NotFoundResponse,
  Server,
  invoke,
  toErrorResponse,
  type AomLoggerEngine,
  type HttpCtx,
  type InvokeCall,
} from "@aom-js/api";

const created: string[] = [];

@Controller()
class Caller {
  name = "token";

  @OnInstance()
  static async check() {
    created.push("caller");
  }
}

@Controller()
class Gate {
  @Middleware()
  static async Closed() {
    throw new AccessDenyResponse("APP:CLOSED");
  }
}

@Controller()
class InvokeApi {
  @Post("/echo/:id(\\d+)")
  static async echo(
    @Params() params: object,
    @Query() query: object,
    @Headers("x-key") key: string,
    @Cookies() cookies: object,
    @Body() body: object,
    @Ctx() ctx: HttpCtx,
  ) {
    ctx.res.setHeader("X-Total", 2);
    ctx.res.setHeader("X-Many", ["a", "b"]);
    return { params, query, key, cookies, body, method: ctx.req.method };
  }

  @Get("/who")
  static async who(@This(Caller) own: Caller, @State(Caller) state: Caller) {
    return { name: own.name, same: own === state };
  }

  @Get("/text")
  static async text() {
    return "APP:HELLO";
  }

  @Get("/html")
  static async html(@Ctx() ctx: HttpCtx) {
    ctx.res.setHeader("Content-Type", "text/html; charset=utf-8");
    return "<b>1</b>";
  }

  @Get("/nothing")
  static async nothing() {}

  @Get("/missing")
  static async missing() {
    throw new NotFoundResponse("APP:MISSING");
  }

  @Get("/closed")
  @Before(Gate.Closed)
  static async closed() {
    created.push("closed endpoint");
    return {};
  }

  @Get("/boom")
  static async boom() {
    throw new Error("secret detail");
  }

  @Get("/foreign")
  static async foreign() {
    throw Object.assign(new Error("secret detail"), { status: 409 });
  }

  @Get("/bigint-result")
  static async bigintResult() {
    return { n: 1n };
  }

  @Get("/bigint-error")
  static async bigintError() {
    throw new ErrorMessage("bad", 400, { n: 1n } as never);
  }

  @Get("/stream")
  static async stream(@Ctx() ctx: HttpCtx) {
    ctx.res.setHeader("Content-Type", "image/png");
    return Readable.from(["chunk-a", "chunk-b"]);
  }

  @Get("/stream-plain")
  static async streamPlain() {
    return Readable.from(["x"]);
  }

  @Post("/upload")
  static async upload(@Ctx() ctx: HttpCtx, @Body() body: object) {
    return { type: ctx.req.headers["content-type"], raw: await text(ctx.req), body };
  }

  @Post("/limited")
  @BodyOptions({ limit: 8 })
  static async limited(@Body() body: object) {
    return body;
  }

  @Get("/logged")
  @Before(Logger.Init)
  static async logged() {
    throw new NotFoundResponse("APP:MISSING");
  }

  @Get("/files/:name")
  static async file(@Params() params: object) {
    return params;
  }

  @Get("/self-written")
  @Before(Logger.Init)
  static async selfWritten(@Ctx() ctx: HttpCtx) {
    ctx.res.writeHead(302, { Location: "/" });
  }

  @Get("/self-piped")
  @Before(Logger.Init)
  static async selfPiped(@Ctx() ctx: HttpCtx) {
    await pipeline(Readable.from(["a", "b"]), ctx.res);
  }

  @Get("/failing-stream")
  @Before(Logger.Init)
  static async failingStream() {
    return new Readable({
      read() {
        this.destroy(new Error("disk failure"));
      },
    });
  }

  @Get("/logged-stream")
  @Before(Logger.Init)
  static async loggedStream() {
    return Readable.from(["x"]);
  }
}

describe("invoke: вызов маршрута без сети", () => {
  const i18nizer = new I18nizer("en", "x-locale", "locale", {
    en: { "APP:MISSING": "Missing", "APP:HELLO": "Hello" },
    ru: { "APP:MISSING": "Не найдено", "APP:HELLO": "Привет" },
  });
  const router = new Router(InvokeApi, new OpenApi({ title: "invoke", version: "1" }));
  const run = (endpoint: HandlerFunction, call?: InvokeCall, i18n?: I18nizer) =>
    invoke(router.routeOf(endpoint), call, i18n);
  const json = (answer: { body: string | Readable }) => JSON.parse(answer.body as string);

  let server: Server;
  let base: string;
  const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

  beforeAll(() => {
    server = new Server({ port: 0, url: "http://localhost" }, router, i18nizer);
    base = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    consoleError.mockRestore();
    server.server.close();
  });
  beforeEach(() => {
    consoleError.mockClear();
    created.length = 0;
  });

  it("успех: шаги получают все значения запроса, ответ несёт статус, заголовки и JSON", async () => {
    const answer = await run(InvokeApi.echo, {
      params: { id: "7" },
      query: { tag: ["a", "b"] },
      headers: { "X-Key": "k", Cookie: "sid=a%20b" },
      body: { name: "n" },
    });
    expect(answer.status).toBe(200);
    expect(answer.headers).toEqual({
      "content-type": "application/json",
      "x-total": "2",
      "x-many": ["a", "b"],
    });
    expect(json(answer)).toEqual({
      params: { id: "7" },
      query: { tag: ["a", "b"] },
      key: "k",
      cookies: { sid: "a b" },
      body: { name: "n" },
      method: "POST",
    });
  });

  it("preset: шаг получает положенный объект, класс не создаётся", async () => {
    const caller = Object.assign(new Caller(), { name: "bot" });
    expect(json(await run(InvokeApi.who, { preset: [[Caller, caller]] }))).toEqual({
      name: "bot",
      same: true,
    });
    expect(created).toEqual([]);
  });

  it("тот же ответ, что по HTTP: статус, тип и тело", async () => {
    const paths: Array<[HandlerFunction, string]> = [
      [InvokeApi.text, "/text"],
      [InvokeApi.html, "/html"],
      [InvokeApi.nothing, "/nothing"],
      [InvokeApi.missing, "/missing"],
      [InvokeApi.closed, "/closed"],
      [InvokeApi.boom, "/boom"],
      [InvokeApi.foreign, "/foreign"],
      [InvokeApi.bigintResult, "/bigint-result"],
      [InvokeApi.bigintError, "/bigint-error"],
      [InvokeApi.stream, "/stream"],
      [InvokeApi.streamPlain, "/stream-plain"],
    ];
    for (const [endpoint, path] of paths) {
      const http = await fetch(`${base}${path}?locale=ru`);
      const answer = await run(endpoint, { query: { locale: "ru" } }, i18nizer);
      const body = answer.body instanceof Readable ? await text(answer.body) : answer.body;
      expect([path, answer.status, answer.headers["content-type"], body]).toEqual([
        path,
        http.status,
        http.headers.get("content-type"),
        await http.text(),
      ]);
    }
  });

  it("отказ 4xx: код в теле, в журнал сервера не пишется, эндпоинт за отказавшим шагом не вызван", async () => {
    const answer = await run(InvokeApi.closed);
    expect(answer.status).toBe(403);
    expect(json(answer)).toEqual({ message: "APP:CLOSED", status: 403 });
    expect(created).toEqual([]);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("сбой 5xx: наружу только код, исключение - в журнал", async () => {
    const answer = await run(InvokeApi.boom);
    expect(answer.status).toBe(500);
    expect(json(answer)).toEqual({ message: "AOM_API:SERVER_ERROR", status: 500 });
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect((consoleError.mock.calls[0][1] as Error).message).toBe("secret detail");
  });

  it("без I18nizer коды остаются кодами, с ним - переводятся по заголовку", async () => {
    expect(json(await run(InvokeApi.missing)).message).toBe("APP:MISSING");
    const headers = { "X-Locale": "ru" };
    expect(json(await run(InvokeApi.missing, { headers }, i18nizer)).message).toBe("Не найдено");
  });

  it("параметры пути проверяются правилом маршрута, как адрес на сервере", async () => {
    for (const params of [{ id: "abc" }, {}, undefined]) {
      const answer = await run(InvokeApi.echo, { params });
      expect(answer.status).toBe(404);
      expect(json(answer).message).toBe("AOM_API:PATH_NOT_FOUND");
    }
  });

  it("параметры доходят до шага, как из адреса: только имена пути, в процентной записи", async () => {
    const call = { params: { name: "счёт 1", admin: "1" } };
    expect(json(await run(InvokeApi.file, call))).toEqual(
      await (await fetch(`${base}/files/${encodeURIComponent("счёт 1")}`)).json(),
    );
    expect(json(await run(InvokeApi.file, { params: { name: "a/b" } }))).toEqual(
      await (await fetch(`${base}/files/${encodeURIComponent("a/b")}`)).json(),
    );
    expect((await run(InvokeApi.file, { params: { name: ".." } })).status).toBe(404);
  });

  it("шаг сам пишет ответ - 500 сразу, даже если он ждёт конца записи", async () => {
    for (const endpoint of [InvokeApi.selfWritten, InvokeApi.selfPiped]) {
      const answer = await run(endpoint);
      expect(answer.status).toBe(500);
      expect(json(answer).message).toBe("AOM_API:SERVER_ERROR");
      expect(consoleError.mock.calls.some(([, err]) => /ctx\.res/.test(String(err)))).toBe(true);
      consoleError.mockClear();
    }
  });

  it("упавший слушатель итога не отменяет ответ", async () => {
    const engine = Logger.ENGINE;
    const ok = () => {};
    const warn = () => {
      throw new Error("log transport is down");
    };
    Logger.ENGINE = { info: ok, log: ok, warn, error: ok, debug: ok } satisfies AomLoggerEngine;
    try {
      expect((await run(InvokeApi.logged)).status).toBe(404);
      expect(consoleError).toHaveBeenCalledTimes(1);
    } finally {
      Logger.ENGINE = engine;
    }
  });

  it("уже прочитанный поток тела - сразу ошибка вызова, а не вечное ожидание", async () => {
    const raw = Readable.from(["{}"]);
    await text(raw);
    const headers = { "content-type": "application/json" };
    await expect(run(InvokeApi.limited, { headers, raw })).rejects.toThrow("already");
  });

  it("поток тела закрыли, не дочитав, - ответ об ошибке, а не вечное ожидание", async () => {
    const headers = { "content-type": "application/json" };
    const before = new PassThrough();
    const answer = run(InvokeApi.limited, { headers, raw: before });
    before.destroy();
    expect((await answer).status).toBe(500);

    const midway = new PassThrough();
    const pending = run(InvokeApi.limited, { headers, raw: midway });
    midway.write("{");
    setTimeout(() => midway.destroy(), 5);
    expect((await pending).status).toBe(500);
  });

  it("повторённый заголовок склеивается, как на сервере", async () => {
    const headers = { cookie: ["a=1", "b=2"], "x-key": ["k1", "k2"] };
    const answer = json(await run(InvokeApi.echo, { params: { id: "7" }, headers }));
    expect(answer.cookies).toEqual({ a: "1", b: "2" });
    expect(answer.key).toBe("k1, k2");
  });

  it("сбой потока ответа: в журнал, без записи об успехе", async () => {
    const engine = Logger.ENGINE;
    const info = vi.fn();
    Logger.ENGINE = { info, log: info, warn: info, error: info, debug: info };
    try {
      const { body } = await run(InvokeApi.failingStream);
      await expect(text(body as Readable)).rejects.toThrow("disk failure");
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(info).toHaveBeenCalledTimes(1); // только запись о начале
      expect(consoleError).toHaveBeenCalledTimes(1);
    } finally {
      Logger.ENGINE = engine;
    }
  });

  it("поток отдаётся как есть, с типом обработчика", async () => {
    const answer = await run(InvokeApi.stream);
    expect(answer.status).toBe(200);
    expect(answer.headers["content-type"]).toBe("image/png");
    expect(answer.body).toBeInstanceOf(Readable);
    expect((await buffer(answer.body as Readable)).toString()).toBe("chunk-achunk-b");
  });

  it("тело потоком: шаг читает его из ctx.req", async () => {
    const answer = await run(InvokeApi.upload, {
      headers: { "Content-Type": "multipart/form-data; boundary=B" },
      raw: Readable.from([Buffer.from("part-1 "), Buffer.from("part-2")]),
    });
    expect(json(answer)).toEqual({
      type: "multipart/form-data; boundary=B",
      raw: "part-1 part-2",
      body: {},
    });
  });

  it("JSON потоком разбирается, как на сервере, с лимитом маршрута", async () => {
    const headers = { "content-type": "application/json" };
    const send = (raw: string) => run(InvokeApi.limited, { headers, raw: Readable.from([raw]) });
    expect(json(await send('{"a":1}'))).toEqual({ a: 1 });
    const refused = await send('{"a":12345}');
    expect(refused.status).toBe(413);
    expect(refused.headers).toEqual({ "content-type": "application/json" });
  });

  it("Logger пишет итог внутреннего вызова: сразу, а для потока - когда он дочитан", async () => {
    const engine = Logger.ENGINE;
    const warn = vi.fn();
    const info = vi.fn();
    Logger.ENGINE = { info, log: info, warn, error: info, debug: info } satisfies AomLoggerEngine;
    try {
      await run(InvokeApi.logged);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][1].status).toBe(404);

      info.mockClear();
      const { body } = await run(InvokeApi.loggedStream);
      expect(info).toHaveBeenCalledTimes(1); // только запись о начале
      await text(body as Readable);
      if (!(body as Readable).closed) await once(body as Readable, "close");
      expect(info).toHaveBeenCalledTimes(2);
      expect(info.mock.calls[1][0]).toBe("Request success:");
    } finally {
      Logger.ENGINE = engine;
    }
  });

  it("toErrorResponse: готовый ответ - как есть, чужая ошибка - кодом по статусу", () => {
    const own = new NotFoundResponse("APP:MISSING");
    expect(toErrorResponse(own)).toBe(own);
    expect(toErrorResponse({ status: 409 }).message).toBe("AOM_API:ERROR_CONFLICT");
    expect(toErrorResponse(new Error("x")).status).toBe(500);
  });
});
