import http from "node:http";
import { finished, Readable } from "node:stream";
import { matchParams, type AomRoute, type RoutePreset } from "@aom-js/router";

//
import { messages } from "../constants";
import { NotFoundResponse } from "../responses";
import { type I18nizer } from "./i18nizer";
import {
  localizer,
  logFailure,
  requestValues,
  toAnswer,
  toErrorAnswer,
  toErrorResponse,
  type Answer,
  type StringStructures,
} from "./answer";

/** Input of {@link invoke} — the parts of a request; everything is optional. */
export interface InvokeCall {
  /**
   * Path parameters by name, plain (not percent-encoded). Steps get them as from an address (see
   * `matchParams`); values no address could carry to the route are answered with 404.
   */
  params?: Record<string, string>;
  query?: Record<string, string | string[]>;
  /** Header names in any case: steps read them lower-cased, as from the server. */
  headers?: Record<string, string | string[]>;
  /** Ready body, as after `JSON.parse`; `\@Body` gets it as is, without the size limit. */
  body?: unknown;
  /**
   * Body as a stream, for steps that read `ctx.req` themselves (multipart). The stream becomes
   * `ctx.req`: `headers`, `method` and `socket` are set on it, so it must not be the `req` of
   * another request. Closing it and handling its errors is up to the caller. Without `body`, a
   * JSON stream (by `content-type`) is parsed for `\@Body`.
   */
  raw?: Readable;
  /** Ready instances for the request state — "who is calling", see `RoutePreset`. */
  preset?: RoutePreset;
}

/** Result of {@link invoke}: the answer `Server` would send. Header names are lower-cased. */
export interface InvokeAnswer {
  status: number;
  headers: Record<string, string | string[]>;
  /** JSON or text as a string; a stream result — as the handler returned it, for the caller to read or destroy. */
  body: string | Readable;
}

/**
 * Runs a route inside the process, without a network request, and returns the answer `Server` would
 * send: the same chain of steps, the same status, headers set by steps, serialization, translation
 * and error codes (see {@link toErrorResponse}; a 5xx failure goes to `console.error`, only its code
 * is returned). Never rejects because of the route: a failure is an answer with its status.
 * Rejects only for a `raw` stream that is already read or destroyed.
 *
 * Steps get a `ctx.req` with `headers`, `method` and `socket.remoteAddress === "internal"` only (no
 * `url`), and a `ctx.res` whose headers (except `Connection`) become the answer's. A step that
 * writes to `ctx.res` itself, `flushHeaders` included, is not supported: the answer is 500 at once,
 * though the step may go on. CORS headers are the server's and are not added.
 *
 * @param route - from `Router.routeOf(Class.method)` or `Router.routes`
 * @param i18nizer - translates message codes; pass the one given to `Server`, which adds the
 * package's own dictionaries to it. Without it codes stay codes
 *
 * @example
 * ```ts
 * import { invoke } from "@aom-js/api";
 *
 * const answer = await invoke(router.routeOf(Orders.get), {
 *   params: { orderId: "7" },
 *   preset: [[CurrentUser, user]], // \@This(CurrentUser) gets `user`, no token is parsed
 * });
 * // answer.status === 200, JSON.parse(answer.body)
 * ```
 */
export async function invoke(
  route: AomRoute,
  call: InvokeCall = {},
  i18nizer?: I18nizer,
): Promise<InvokeAnswer> {
  const headers: StringStructures = {};
  for (const [name, value] of Object.entries(call.headers ?? {})) {
    const key = name.toLowerCase();
    // node hands a repeated header over as one string
    headers[key] = Array.isArray(value) ? value.join(key === "cookie" ? "; " : ", ") : value;
  }
  const { query = {}, body, preset, raw } = call;
  // a step reading such a stream would wait for its end forever
  if (raw && (raw.readableEnded || raw.destroyed)) {
    throw new Error("invoke: the raw stream is already read or destroyed");
  }
  const localize = localizer(i18nizer, headers, query);

  const req = Object.assign(raw ?? Readable.from([]), {
    headers,
    method: route.method.toUpperCase(),
    socket: { remoteAddress: "internal" },
  }) as unknown as http.IncomingMessage;
  // a real response object without a socket: steps set headers and listen to it as usual
  const res = new http.ServerResponse(req);
  // without a socket a step writing to `res` would wait for the end of the write forever
  const written = new Promise<never>((_, reject) => {
    const refuse = (result: unknown) => () => {
      reject(new Error(`${route.path}: a step writes to ctx.res itself, invoke can't answer`));
      return result;
    };
    const [self, accepted] = [refuse(res), refuse(true)];
    Object.assign(res, { writeHead: self, flushHeaders: self, write: accepted, end: self });
  });

  let answer: Answer;
  try {
    // on the network a value that fails the parameter's validator never reaches the route
    const params = matchParams(route.path, call.params ?? {});
    if (!params) throw new NotFoundResponse(messages.PATH_NOT_FOUND);

    const values = requestValues(route, { req, res }, { headers, query, params, body });
    const result = await Promise.race([route.apply(values, { preset }), written]);
    answer = toAnswer(result, res, localize);
  } catch (err) {
    const errorResponse = toErrorResponse(err);
    try {
      logFailure("Invoke error:", err, errorResponse.status);
    } catch {
      // an exception that can't even be printed must not replace the answer
    }
    answer = toErrorAnswer(errorResponse, res, localize);
  }
  // set for an unread body (see requestValues): there is no connection here
  res.removeHeader("Connection");
  const headersSet = Object.entries(res.getHeaders()).map(([name, value]) => [
    name,
    Array.isArray(value) ? value : String(value),
  ]);

  // nothing is sent, so the events steps wait for (Logger's record, freeing resources) are ours
  res.statusCode = answer.status;
  const emit = (event: string) => {
    try {
      res.emit(event);
    } catch (err) {
      // the route has already done its work: a failed listener must not turn it into a failure
      console.error("Invoke listener error:", err);
    }
  };
  if (answer.body instanceof Readable) {
    finished(answer.body, { writable: false }, (err) => {
      // as on the server: a reader that left is not an error, and there is no "finish" either way
      if (err && err.code !== "ERR_STREAM_PREMATURE_CLOSE") console.error("Stream error:", err);
      if (!err) emit("finish");
      emit("close");
    });
  } else {
    emit("finish");
    emit("close");
  }

  return { ...answer, headers: Object.fromEntries(headersSet) };
}
