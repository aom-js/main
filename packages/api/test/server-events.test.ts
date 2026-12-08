import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import type { PassThrough } from "node:stream";
import {
  Controller,
  Get,
  Middleware,
  Before,
  Headers,
  Ctx,
  Router,
  OpenApi,
  Responses,
} from "@aom-js/router";
import { ComponentSchema, PropertySchema } from "@aom-js/schemer";
import {
  AomServerEvents,
  AuthRequiredResponse,
  Server,
  formatServerEvent,
  type HttpCtx,
  type HttpResponse,
} from "@aom-js/api";

@ComponentSchema()
class Unread {
  @PropertySchema.Number({})
  total!: number;
}

@ComponentSchema()
class Notice {
  @PropertySchema.String({})
  text!: string;
}

// заглушка ответа: реестру нужен только setHeader
function fakeRes() {
  const headers: Record<string, string> = {};
  const res = { setHeader: (name: string, value: string) => (headers[name] = value) };
  return { res: res as unknown as HttpResponse, headers };
}

// всё, что поток успел накопить (PassThrough без читателя держит записанное в буфере)
const drained = (stream: PassThrough) => String(stream.read() ?? "");

describe("formatServerEvent: кадр события", () => {
  it("без строки event: — data одной строкой JSON, пустая строка в конце", () => {
    expect(formatServerEvent({ type: "unread", unread: { total: 2 } })).toBe(
      'data: {"type":"unread","unread":{"total":2}}\n\n',
    );
  });

  it("id — перед data, если задан", () => {
    expect(formatServerEvent(1, "42")).toBe("id: 42\ndata: 1\n\n");
  });

  it("перевод строки внутри данных не рвёт кадр: JSON экранирует его", () => {
    expect(formatServerEvent({ text: "a\nb\r\nc" })).toBe('data: {"text":"a\\nb\\r\\nc"}\n\n');
  });

  it("перевод строки в id — ошибка", () => {
    expect(() => formatServerEvent(1, "1\n2")).toThrow();
    expect(() => formatServerEvent(1, "1\r2")).toThrow();
  });
});

describe("AomServerEvents: реестр потоков", () => {
  it("connect ставит заголовки потока и кладёт первый кадр", () => {
    const events = new AomServerEvents({ unread: Unread }, { heartbeat: 0 });
    const { res, headers } = fakeRes();
    const stream = events.connect("a", res);

    expect(headers).toEqual({
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    expect(drained(stream)).toBe(": connected\n\n");
    stream.destroy();
  });

  it("с retry первый кадр — retry", () => {
    const events = new AomServerEvents({ unread: Unread }, { heartbeat: 0, retry: 3000 });
    const stream = events.connect("a", fakeRes().res);
    expect(drained(stream)).toBe("retry: 3000\n\n");
    stream.destroy();
  });

  it("send — конверт только потокам своего id, broadcast — всем", () => {
    const events = new AomServerEvents({ unread: Unread }, { heartbeat: 0 });
    const [a1, a2, b] = ["a", "a", "b"].map((id) => events.connect(id, fakeRes().res));
    [a1, a2, b].forEach(drained);

    events.send("a", "unread", { total: 1 }, "7");
    const one = 'id: 7\ndata: {"type":"unread","unread":{"total":1}}\n\n';
    expect([a1, a2, b].map(drained)).toEqual([one, one, ""]);

    events.broadcast("unread", { total: 2 });
    expect([a1, a2, b].map(drained)).toEqual(
      Array(3).fill('data: {"type":"unread","unread":{"total":2}}\n\n'),
    );
    [a1, a2, b].forEach((s) => s.destroy());
  });

  it("sendEnvelope и broadcastEnvelope — готовый конверт как есть", () => {
    const events = new AomServerEvents({ unread: Unread, notice: Notice }, { heartbeat: 0 });
    const [a, b] = ["a", "b"].map((id) => events.connect(id, fakeRes().res));
    [a, b].forEach(drained);

    events.sendEnvelope("a", { type: "notice", notice: { text: "x" } }, "3");
    expect([a, b].map(drained)).toEqual([
      'id: 3\ndata: {"type":"notice","notice":{"text":"x"}}\n\n',
      "",
    ]);
    events.broadcastEnvelope({ type: "unread", unread: { total: 5 } });
    expect([a, b].map(drained)).toEqual(
      Array(2).fill('data: {"type":"unread","unread":{"total":5}}\n\n'),
    );
    [a, b].forEach((s) => s.destroy());
  });

  it("неверный конверт — ошибка у отправителя, кадр не уходит", () => {
    const events = new AomServerEvents({ unread: Unread, notice: Notice }, { heartbeat: 0 });
    const stream = events.connect("a", fakeRes().res);
    drained(stream);
    const wrong = [
      { type: "other", other: { total: 1 } }, // типа нет в словаре
      { type: "unread" }, // значения нет
      { type: "unread", unread: null },
      { type: "unread", unread: { total: 1 }, notice: { text: "x" } }, // лишний ключ
      { type: "unread", unread: { total: 1 }, extra: 1 },
    ];
    for (const envelope of wrong) {
      expect(() => events.sendEnvelope("a", envelope as never)).toThrow();
      expect(() => events.broadcastEnvelope(envelope as never)).toThrow();
    }
    expect(() => events.send("a", "unread", null as never)).toThrow();
    expect(() => events.send("nobody", "unread", undefined as never)).toThrow();
    expect(drained(stream)).toBe("");
    stream.destroy();
  });

  it("проверка по классу: вне production неверное значение — ошибка у отправителя, кадр не уходит", () => {
    const events = new AomServerEvents({ unread: Unread }, { heartbeat: 0 });
    const stream = events.connect("a", fakeRes().res);
    drained(stream);
    expect(() => events.send("a", "unread", { total: "x" } as never)).toThrow("unread");
    expect(() => events.broadcastEnvelope({ type: "unread", unread: {} as never })).toThrow();
    expect(drained(stream)).toBe("");
    stream.destroy();
  });

  it("проверка по классу выключена: validate: false или NODE_ENV=production", () => {
    const off = new AomServerEvents({ unread: Unread }, { heartbeat: 0, validate: false });
    const stream = off.connect("a", fakeRes().res);
    drained(stream);
    off.send("a", "unread", { total: "x" } as never);
    expect(drained(stream)).toBe('data: {"type":"unread","unread":{"total":"x"}}\n\n');
    stream.destroy();

    vi.stubEnv("NODE_ENV", "production");
    try {
      const prod = new AomServerEvents({ unread: Unread });
      expect(() => prod.send("nobody", "unread", { total: "x" } as never)).not.toThrow();
      // явная опция сильнее умолчания
      const forced = new AomServerEvents({ unread: Unread }, { validate: true });
      expect(() => forced.send("nobody", "unread", { total: "x" } as never)).toThrow();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // значение — полная строка из базы: в кадр уходят только поля класса события, конверт цел
  it("проверка по классу приводит значение: лишние поля отсекаются, конверт сохраняется — и в production при validate: true", () => {
    const row = { total: 3, secret: "s", org: { id: "o" } };
    const strict = new AomServerEvents({ unread: Unread }, { heartbeat: 0, validate: true });
    const stream = strict.connect("a", fakeRes().res);
    drained(stream);
    strict.send("a", "unread", row as never);
    expect(drained(stream)).toBe('data: {"type":"unread","unread":{"total":3}}\n\n');
    strict.sendEnvelope("a", { type: "unread", unread: row as never });
    expect(drained(stream)).toBe('data: {"type":"unread","unread":{"total":3}}\n\n');
    // отправителю значение не портится
    expect(row).toEqual({ total: 3, secret: "s", org: { id: "o" } });

    vi.stubEnv("NODE_ENV", "production");
    try {
      strict.send("a", "unread", row as never);
      expect(drained(stream)).toBe('data: {"type":"unread","unread":{"total":3}}\n\n');
    } finally {
      vi.unstubAllEnvs();
      stream.destroy();
    }
  });

  it("ключ type в словаре — ошибка: он занят типом конверта", () => {
    expect(() => new AomServerEvents({ type: Unread })).toThrow();
  });

  it("send по неизвестному id ничего не делает и не бросает", () => {
    const events = new AomServerEvents({ unread: Unread });
    expect(() => events.send("nobody", "unread", { total: 1 })).not.toThrow();
  });

  it("disconnect снимает поток, последний — вместе с ключом", () => {
    const events = new AomServerEvents({ unread: Unread }, { heartbeat: 0 });
    const [a1, a2] = ["a", "a"].map((id) => events.connect(id, fakeRes().res));

    events.disconnect("a", a1);
    expect(events.connections.get("a")).toEqual([a2]);
    events.disconnect("a", a2);
    expect(events.connections.has("a")).toBe(false);
    // поток без ключей открыт и получает broadcast
    [a1, a2].forEach(drained);
    events.broadcast("unread", { total: 1 });
    expect(drained(a2)).toBe('data: {"type":"unread","unread":{"total":1}}\n\n');
    [a1, a2].forEach((s) => s.destroy());
  });

  it("закрытие потока снимает его с реестра", async () => {
    const events = new AomServerEvents({ unread: Unread }, { heartbeat: 0 });
    const stream = events.connect("a", fakeRes().res);
    stream.destroy();
    await new Promise((resolve) => stream.once("close", resolve));
    expect(events.connections.has("a")).toBe(false);
  });

  it("поток под несколькими ключами: кадр по каждому ключу, по набору ключей и broadcast — один раз", () => {
    const events = new AomServerEvents({ unread: Unread }, { heartbeat: 0 });
    const many = events.connect(["user:1", "org:1", "mgmt:1"], fakeRes().res);
    const one = events.connect("org:1", fakeRes().res);
    const other = events.connect(["user:2", "org:2"], fakeRes().res);
    [many, one, other].forEach(drained);
    const frame = (total: number) => `data: {"type":"unread","unread":{"total":${total}}}\n\n`;

    for (const key of ["user:1", "org:1", "mgmt:1"]) {
      events.send(key, "unread", { total: 1 });
      expect(drained(many)).toBe(frame(1));
    }
    expect([one, other].map(drained)).toEqual([frame(1), ""]); // org:1 — и его ключ
    events.send(["user:1", "org:1", "mgmt:1", "org:1"], "unread", { total: 2 });
    expect([many, one, other].map(drained)).toEqual([frame(2), frame(2), ""]);
    events.sendEnvelope(["mgmt:1", "org:2"], { type: "unread", unread: { total: 3 } });
    expect([many, one, other].map(drained)).toEqual([frame(3), "", frame(3)]);
    events.broadcast("unread", { total: 4 });
    expect([many, one, other].map(drained)).toEqual(Array(3).fill(frame(4)));
    [many, one, other].forEach((s) => s.destroy());
  });

  it("закрытие потока снимает его со всех ключей: реестр пуст", async () => {
    const events = new AomServerEvents({ unread: Unread }, { heartbeat: 0 });
    const stream = events.connect(["a", "b", "c"], fakeRes().res);
    expect([...events.connections.keys()]).toEqual(["a", "b", "c"]);
    stream.destroy();
    await new Promise((resolve) => stream.once("close", resolve));
    expect(events.connections.size).toBe(0);
    // и broadcast о нём забыл: в закрытый поток не пишет
    const write = vi.spyOn(stream, "write");
    events.broadcast("unread", { total: 1 });
    expect(write).not.toHaveBeenCalled();
  });

  it("attach и detach меняют ключи живых потоков с ключом byKey, drop снимает ключ со всех", () => {
    const events = new AomServerEvents({ unread: Unread }, { heartbeat: 0 });
    const [x1, x2, y] = [["user:1", "org:x"], ["user:2", "org:x"], ["org:y"]].map((ids) =>
      events.connect(ids, fakeRes().res),
    );
    [x1, x2, y].forEach(drained);
    const frame = 'data: {"type":"unread","unread":{"total":1}}\n\n';

    events.attach("org:x", "mgmt:m").attach("org:y", "mgmt:m").attach("org:x", "mgmt:m");
    expect(events.connections.get("mgmt:m")).toEqual([x1, x2, y]);
    events.send("mgmt:m", "unread", { total: 1 });
    expect([x1, x2, y].map(drained)).toEqual([frame, frame, frame]);

    events.detach("org:x", "mgmt:m");
    expect(events.connections.get("mgmt:m")).toEqual([y]);
    expect(events.connections.get("org:x")).toEqual([x1, x2]);

    events.attach("org:x", "mgmt:m").drop("mgmt:m");
    expect(events.connections.has("mgmt:m")).toBe(false);
    events.send("mgmt:m", "unread", { total: 1 });
    expect([x1, x2, y].map(drained)).toEqual(["", "", ""]);
    // потоки живы: свои ключи на месте, broadcast доходит и до потока без ключей
    events.drop("org:y");
    events.broadcast("unread", { total: 1 });
    expect([x1, x2, y].map(drained)).toEqual([frame, frame, frame]);
    // неизвестный byKey — ничего
    events.attach("nobody", "k").detach("nobody", "k").drop("nobody");
    expect(events.connections.has("k")).toBe(false);
    [x1, x2, y].forEach((s) => s.destroy());
  });

  it("ключ, добавленный attach, снимается закрытием потока", async () => {
    const events = new AomServerEvents({ unread: Unread }, { heartbeat: 0 });
    const stream = events.connect("org:x", fakeRes().res);
    events.attach("org:x", "mgmt:m");
    stream.destroy();
    await new Promise((resolve) => stream.once("close", resolve));
    expect(events.connections.size).toBe(0);
  });

  it("close(key) завершает потоки ключа и сразу снимает их со всех ключей; heartbeat в завершённый поток не пишет", async () => {
    const events = new AomServerEvents({ unread: Unread }, { heartbeat: 10 });
    const [x, y] = [["user:1", "mgmt:m"], ["user:2"]].map((ids) =>
      events.connect(ids, fakeRes().res),
    );
    events.close("mgmt:m").close("nobody");
    expect(x.writableEnded).toBe(true);
    expect([...events.connections.keys()]).toEqual(["user:2"]);
    const write = vi.spyOn(x, "write");
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(write).not.toHaveBeenCalled();
    events.broadcast("unread", { total: 1 });
    expect(write).not.toHaveBeenCalled();
    expect(y.writableEnded).toBe(false);
    y.destroy();
  });

  it("heartbeat пишет комментарий ping, после закрытия — перестаёт", async () => {
    const events = new AomServerEvents({ unread: Unread }, { heartbeat: 20 });
    const stream = events.connect("a", fakeRes().res);
    drained(stream);
    await new Promise((resolve) => setTimeout(resolve, 70));
    expect(drained(stream)).toMatch(/^(: ping\n\n)+$/);

    stream.destroy();
    await new Promise((resolve) => stream.once("close", resolve));
    const write = vi.spyOn(stream, "write");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(write).not.toHaveBeenCalled();
  });
});

// клиент SSE на http.get: статус, заголовки и всё принятое тело; destroy — уход клиента
function listen(url: string, headers: Record<string, string> = {}) {
  let body = "";
  let request!: http.ClientRequest;
  const response = new Promise<http.IncomingMessage>((resolve, reject) => {
    request = http.get(url, { headers }, (res) => {
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      resolve(res);
    });
    request.on("error", reject);
  });
  return { response, body: () => body, destroy: () => request.destroy() };
}

const until = async (check: () => boolean, ms = 1000) => {
  for (const start = Date.now(); !check();) {
    if (Date.now() - start > ms) throw new Error("не дождались");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

describe("AomServerEvents через реальный Server", () => {
  const events = new AomServerEvents({ unread: Unread }, { heartbeat: 50 });
  const docs = new OpenApi({ title: "t", version: "1" });
  let server: Server;
  let base: string;

  @Controller()
  class Gate {
    @Middleware()
    static async Check(@Headers("x-user") user?: string) {
      if (!user) throw new AuthRequiredResponse("auth required");
    }
  }

  @Controller()
  @Before(Gate.Check)
  class Events {
    @Get("/events")
    @Responses(events.JSONSchema("поток событий"))
    static Connect(@Headers("x-user") user: string, @Ctx() { res }: HttpCtx) {
      // несколько ключей через запятую
      return events.connect(user.split(","), res);
    }
  }

  beforeAll(async () => {
    server = new Server({ port: 0, url: "http://localhost" }, new Router(Events, docs));
    // проверка таймаутов запускается по событию listening — до него настройки ещё применяются
    server.server.requestTimeout = 100;
    server.server.headersTimeout = 100;
    (
      server.server as unknown as { connectionsCheckingInterval: number }
    ).connectionsCheckingInterval = 20;
    await new Promise((resolve) => server.server.once("listening", resolve));
    base = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;
  });

  afterAll(() => {
    server.server.closeAllConnections();
    server.server.close();
  });

  it("заголовки потока и первый кадр приходят сразу", async () => {
    const client = listen(`${base}/events`, { "x-user": "first" });
    const res = await client.response;
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("text/event-stream; charset=utf-8");
    expect(res.headers["cache-control"]).toBe("no-cache");
    expect(res.headers["x-accel-buffering"]).toBe("no");
    await until(() => client.body().length > 0);
    expect(client.body()).toBe(": connected\n\n");
    client.destroy();
  });

  it("send доходит до своего id, не до чужого; broadcast — до всех", async () => {
    const [mine, other] = [
      listen(`${base}/events`, { "x-user": "mine" }),
      listen(`${base}/events`, { "x-user": "other" }),
    ];
    await Promise.all([mine.response, other.response]);
    await until(() => events.connections.has("mine") && events.connections.has("other"));

    events.send("mine", "unread", { total: 1 });
    await until(() => mine.body().includes('data: {"type":"unread","unread":{"total":1}}'));
    events.broadcast("unread", { total: 2 });
    await until(() => mine.body().includes('total":2') && other.body().includes('total":2'));
    expect(other.body()).not.toContain('total":1');
    mine.destroy();
    other.destroy();
  });

  it("close(key): ответ клиенту завершается штатно, поток снят со всех ключей", async () => {
    const client = listen(`${base}/events`, { "x-user": "closed,closed-org" });
    const res = await client.response;
    await until(() => events.connections.has("closed-org"));
    events.send("closed-org", "unread", { total: 9 });
    const ended = new Promise((resolve) => res.once("end", resolve));
    events.close("closed-org");
    await ended;
    // кадр, записанный до close, дошёл
    expect(client.body()).toContain('total":9');
    expect(events.connections.has("closed")).toBe(false);
    expect(events.connections.has("closed-org")).toBe(false);
  });

  it("heartbeat: комментарий ping по таймеру", async () => {
    const client = listen(`${base}/events`, { "x-user": "ping" });
    await client.response;
    await until(() => client.body().includes(": ping\n\n"));
    client.destroy();
  });

  it("уход клиента: поток снят с реестра, console.error не вызван", async () => {
    const error = vi.spyOn(console, "error");
    try {
      const client = listen(`${base}/events`, { "x-user": "gone" });
      await client.response;
      await until(() => events.connections.has("gone"));
      client.destroy();
      await until(() => !events.connections.has("gone"));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });

  it("requestTimeout не рвёт долгий GET: принятый запрос уже не считается", async () => {
    // контроль: недосланные заголовки тот же сервер рвёт по таймауту (408)
    const raw = net.connect((server.server.address() as AddressInfo).port, "127.0.0.1");
    let rawOut = "";
    raw.on("data", (d) => (rawOut += d));
    raw.write("GET /events HTTP/1.1\r\nHost: x\r\n");
    const client = listen(`${base}/events`, { "x-user": "long" });
    await client.response;
    await until(() => rawOut.startsWith("HTTP/1.1 408"));
    raw.destroy();

    await new Promise((resolve) => setTimeout(resolve, 300));
    events.send("long", "unread", { total: 3 });
    await until(() => client.body().includes('total":3'));
    client.destroy();
  });

  it("JSONSchema реестра: поток в OpenAPI с событиями словаря", () => {
    expect(events.JSONSchema("поток событий")).toEqual({
      status: 200,
      description: "поток событий",
      events: { unread: Unread },
    });
    const media =
      docs.toJSON().paths!["/events"]!.get!.responses!["200"].content["text/event-stream"];
    expect(media.schema).toEqual({ type: "array", items: media.itemSchema });
    expect(media.itemSchema.properties.data.contentSchema).toEqual({
      type: "object",
      required: ["type"],
      properties: { type: { enum: ["unread"] }, unread: { $ref: "#/components/schemas/Unread" } },
    });
  });

  it("гейт отказал: JSON 401, поток не открыт, реестр пуст", async () => {
    await until(() => events.connections.size === 0); // клиенты прошлых тестов ушли
    const res = await fetch(`${base}/events`);
    expect(res.status).toBe(401);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect((await res.json()).status).toBe(401);
    expect(events.connections.size).toBe(0);
  });
});
