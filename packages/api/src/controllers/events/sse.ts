import { PassThrough } from "node:stream";
import { OpenApi, type OpenApiEventsResponse } from "@aom-js/router";
import { Schemer } from "@aom-js/schemer";
//
import { type ClassConstructor, type HttpResponse } from "../../types";

/** Options of an `AomServerEvents` registry. */
export declare type AomServerEventsOptions = {
  /** Interval of the `: ping` comment frame in ms; `0` turns it off. Default — 25000. */
  heartbeat?: number;
  /** Reconnect delay in ms the client is told once, in the first frame (`retry:`). */
  retry?: number;
  /**
   * Check every value against its dictionary class (`Schemer.validate`: `plainToInstance` +
   * class-validator) before sending; a failed check throws at the sender. Default — on outside
   * production (`process.env.NODE_ENV !== "production"`).
   */
  validate?: boolean;
};

const schemer = new Schemer(OpenApi.refPointerPrefix);

const LINE_BREAK = /[\r\n]/;

const listOf = (ids: string | readonly string[]): readonly string[] =>
  typeof ids === "string" ? [ids] : ids;

/**
 * Event envelope of the dictionary `E`: `{ type: K, [K]: value }` for one key `K` of `E` — a union
 * over the keys. The client reads `type` and takes the value `envelope[envelope.type]`.
 */
export declare type EventEnvelope<E extends Record<string, ClassConstructor>> = {
  [K in keyof E & string]: { type: K } & { [P in K]: InstanceType<E[K]> };
}[keyof E & string];

/**
 * Renders one Server-Sent Events frame: optional `id:`, `data:` with the JSON of `data`, and the
 * blank line closing the frame. No `event:` line — the event type travels inside `data` (the
 * envelope), so the client listens to plain messages. `JSON.stringify` escapes line breaks, so
 * `data` is always one line.
 *
 * @throws {Error} when `eventId` contains a line break — it would split the frame
 */
export function formatServerEvent(data: unknown, eventId?: string): string {
  if (eventId !== undefined && LINE_BREAK.test(eventId)) {
    throw new Error(`Server event id has a line break: ${JSON.stringify(eventId)}`);
  }
  const id = eventId === undefined ? "" : `id: ${eventId}\n`;
  return `${id}data: ${JSON.stringify(data)}\n\n`;
}

/**
 * Registry of Server-Sent Events streams, keyed by application-defined connection keys (e.g. an
 * employee id, an organization id), typed by the dictionary `schemas` (event name →
 * `\@ComponentSchema` class of its `data`). One stream may live under several keys. The SSE route
 * is a plain `\@Get` that returns `connect(ids, res)`: `Server` pipes the returned stream into the
 * response. Streams live in the memory of the current process only: `send`/`broadcast` and the key
 * changes reach this process's clients; other processes deliver through an isolator.
 */
export class AomServerEvents<E extends Record<string, ClassConstructor>> {
  connections: Map<string, PassThrough[]> = new Map();

  /** Keys of every open stream; a stream left without keys still gets `broadcast` until it closes. */
  private readonly streamKeys = new Map<PassThrough, Set<string>>();

  /** @throws {Error} when the dictionary has the key `type` — the envelope's type takes it */
  constructor(
    readonly schemas: E,
    readonly options: AomServerEventsOptions = {},
  ) {
    if (Object.hasOwn(schemas, "type"))
      throw new Error('Server events dictionary has the key "type"');
  }

  /** OpenAPI response of the SSE route for `\@Responses(...)`: the stream with the events of `schemas`. */
  JSONSchema(description: string, status = 200): OpenApiEventsResponse {
    return { status, description, events: this.schemas };
  }

  /**
   * Sets the event-stream headers on `res`, opens a stream with the first frame (`retry:` or
   * `: connected` — headers leave at once, the client sees the connection open), registers it
   * under every key of `ids` with a heartbeat, and drops it from all its keys when it closes.
   * An empty `ids` opens a stream that gets `broadcast` only.
   */
  connect(ids: string | readonly string[], res: HttpResponse): PassThrough {
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");

    const { heartbeat = 25000, retry } = this.options;
    const stream = new PassThrough();
    stream.write(retry === undefined ? ": connected\n\n" : `retry: ${retry}\n\n`);
    this.streamKeys.set(stream, new Set());
    listOf(ids).forEach((id) => this.link(id, stream));

    // a stream ended by close(key) emits "close" only once read to the end: stop the timer here,
    // a write after end would throw on the stream
    const timer =
      heartbeat > 0
        ? setInterval(() => {
            if (stream.writableEnded) clearInterval(timer);
            else stream.write(": ping\n\n");
          }, heartbeat).unref()
        : undefined;
    stream.once("close", () => {
      clearInterval(timer);
      this.forget(stream);
    });
    return stream;
  }

  /** Removes `stream` from `id`'s streams (the stream stays open); the last one removes the key. */
  disconnect(id: string, stream: PassThrough): this {
    const streams = (this.connections.get(id) ?? []).filter((item) => item !== stream);
    if (streams.length) this.connections.set(id, streams);
    else this.connections.delete(id);
    this.streamKeys.get(stream)?.delete(id);
    return this;
  }

  /** Adds `key` to every open stream registered under `byKey`; an unknown `byKey` is a no-op. */
  attach(byKey: string, key: string): this {
    this.streamsOf(byKey).forEach((stream) => this.link(key, stream));
    return this;
  }

  /** Removes `key` from every stream registered under `byKey`; the streams stay open. */
  detach(byKey: string, key: string): this {
    this.streamsOf(byKey).forEach((stream) => this.disconnect(key, stream));
    return this;
  }

  /** Removes `key` from all its streams; the streams stay open. */
  drop(key: string): this {
    this.connections.get(key)?.forEach((stream) => this.streamKeys.get(stream)?.delete(key));
    this.connections.delete(key);
    return this;
  }

  /**
   * Ends every stream under `key`: its response finishes normally after the frames already
   * written, the stream leaves all its keys at once. A client that reconnects on a normal end
   * (with `@microsoft/fetch-event-source` — `onclose` throws) comes back, and the route registers
   * it under the keys of that moment.
   */
  close(key: string): this {
    const streams = this.streamsOf(key);
    this.drop(key);
    streams.forEach((stream) => {
      this.forget(stream);
      stream.end();
    });
    return this;
  }

  /**
   * Writes the envelope `{ type, [type]: value }` to every stream under any key of `ids` — once per
   * stream; an unknown id is a no-op.
   */
  send<K extends keyof E & string>(
    ids: string | readonly string[],
    type: K,
    value: InstanceType<E[K]>,
    eventId?: string,
  ): void {
    this.sendEnvelope(ids, { type, [type]: value } as EventEnvelope<E>, eventId);
  }

  /** Writes the envelope `{ type, [type]: value }` to every open stream, once per stream. */
  broadcast<K extends keyof E & string>(
    type: K,
    value: InstanceType<E[K]>,
    eventId?: string,
  ): void {
    this.broadcastEnvelope({ type, [type]: value } as EventEnvelope<E>, eventId);
  }

  /**
   * Writes a ready envelope (e.g. one that came over the bus) to every stream under any key of
   * `ids` — once per stream.
   *
   * @throws {Error} on a wrong envelope (see `frameOf`) — even when `ids` have no streams
   */
  sendEnvelope(
    ids: string | readonly string[],
    envelope: EventEnvelope<E>,
    eventId?: string,
  ): void {
    const frame = this.frameOf(envelope, eventId);
    // shortcut: a slow client's PassThrough buffers without limit (write() result is ignored), cap or drop the stream once a client is seen lagging
    new Set(listOf(ids).flatMap((id) => this.streamsOf(id))).forEach((stream) =>
      stream.write(frame),
    );
  }

  /** Writes a ready envelope to every open stream, once per stream; throws on a wrong envelope, as `sendEnvelope`. */
  broadcastEnvelope(envelope: EventEnvelope<E>, eventId?: string): void {
    const frame = this.frameOf(envelope, eventId);
    this.streamKeys.forEach((_, stream) => stream.write(frame));
  }

  /** A copy of `id`'s streams: callers change the registry while walking it. */
  private streamsOf(id: string): PassThrough[] {
    return [...(this.connections.get(id) ?? [])];
  }

  /** Registers an open stream under `id`, once. */
  private link(id: string, stream: PassThrough): void {
    const keys = this.streamKeys.get(stream);
    if (!keys || keys.has(id)) return;
    keys.add(id);
    this.connections.set(id, [...(this.connections.get(id) ?? []), stream]);
  }

  /** Removes `stream` from all its keys and from the registry. */
  private forget(stream: PassThrough): void {
    [...(this.streamKeys.get(stream) ?? [])].forEach((id) => this.disconnect(id, stream));
    this.streamKeys.delete(stream);
  }

  /**
   * Frame of a checked envelope.
   *
   * @throws {Error} when `type` is not in the dictionary, the value under `type` is `undefined`/`null`,
   * the envelope has keys besides `type` and its value, or (with `validate`) the value fails its class.
   * With `validate` the frame carries the value brought to its class: fields without rules are cut.
   */
  private frameOf(envelope: EventEnvelope<E>, eventId?: string): string {
    const { type } = envelope;
    if (!Object.hasOwn(this.schemas, type)) {
      throw new Error(`Server event type is not in the dictionary: ${JSON.stringify(type)}`);
    }
    const value = (envelope as Record<string, unknown>)[type];
    if (value === undefined || value === null)
      throw new Error(`Server event "${type}" has no value`);
    const extra = Object.keys(envelope).filter((key) => key !== "type" && key !== type);
    if (extra.length) throw new Error(`Server event "${type}" has extra keys: ${extra.join(", ")}`);
    if (this.options.validate ?? process.env.NODE_ENV !== "production") {
      const { errors, values } = schemer.validate(this.schemas[type], value as object);
      if (errors.length) {
        throw new Error(
          `Server event "${type}" fails its schema: ${errors.map(String).join("; ")}`,
        );
      }
      // the value brought to its class (whitelist drops fields without rules — a full DB row can be
      // sent as is); the envelope keeps its type
      envelope = { type, [type]: values } as EventEnvelope<E>;
    }
    return formatServerEvent(envelope, eventId);
  }
}
