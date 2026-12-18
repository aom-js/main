import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { lazy, type AomRoute, type HttpContextValues } from "@aom-js/router";

//
import { ErrorMessage, ServerErrorResponse } from "../responses";
import { messages } from "../constants";
import { BODY_OPTIONS_MARKER } from "../decorators/body-options";
import type { HttpCtx } from "../types";
import { type I18nizer } from "./i18nizer";
import { parseJsonBody, BODY_UNREAD, DEFAULT_BODY_LIMIT, type BodyParseOptions } from "./body";

// What `Server` and `invoke` do the same way: the values a route gets and the answer made of its
// result or failure. The module is internal: the package exports only `toErrorResponse` from it.

export declare type StringStructures = Record<string, string | string[]>;

// Error code for a third-party exception based on its status: if the package has a ready-made
// response for that status, use its code; otherwise the generic error code; the exception's own
// text/stack is never sent to the client.
const STATUS_ERROR_MESSAGES: Record<number, string> = {
  400: messages.ERROR_WRONG_DATA,
  401: messages.ERROR_AUTH_REQUIRED,
  402: messages.PAYMENT_REQUIRED,
  403: messages.ERROR_ACCESS_DENY,
  404: messages.ERROR_NOT_FOUND,
  409: messages.ERROR_CONFLICT,
  413: messages.ERROR_PAYLOAD_TOO_LARGE,
  423: messages.ERROR_DATA_LOCKED,
  424: messages.ERROR_WRONG_DEPENDENCY,
  429: messages.ERROR_TOO_MANY_REQUESTS,
  500: messages.SERVER_ERROR,
};

/**
 * The response for an exception thrown in the route chain — the one `Server` and `invoke` answer
 * with. The exception's text/stack never gets into it on any branch: it is either a ready-made
 * `ErrorMessage` (returned as is), or the error code matching the exception's `status` (400-599),
 * or the generic `SERVER_ERROR`; an unusable status (outside 200..999) becomes 500.
 */
export function toErrorResponse(err: unknown): ErrorMessage {
  const status = (err as { status: number } | null | undefined)?.status ?? 0;
  let errorResponse: ErrorMessage;
  if (err instanceof ErrorMessage) {
    errorResponse = err;
  } else if (Number.isInteger(status) && status >= 400 && status <= 599) {
    errorResponse = new ErrorMessage(
      STATUS_ERROR_MESSAGES[status] ?? messages.ERROR_MESSAGE,
      status,
    );
  } else {
    // This also covers a status outside the HTTP range (e.g. 99999) - calling writeHead
    // with it would crash the process
    errorResponse = new ServerErrorResponse(messages.SERVER_ERROR);
  }
  // A valid status for the final response is an integer 200..999: 1xx are intermediate
  // informational responses, not final ones (the client would never get a completion and
  // would hang until it times out); non-standard 6xx-9xx are still not rejected, same as
  // before; an ErrorMessage with an invalid status of its own (e.g. from a third-party
  // middleware) is also replaced with a safe one
  if (
    !Number.isInteger(errorResponse.status) ||
    errorResponse.status < 200 ||
    errorResponse.status > 999
  ) {
    errorResponse = new ServerErrorResponse(messages.SERVER_ERROR);
  }
  return errorResponse;
}

// An answer below 500 is expected (4xx is the client's mistake), and Logger records it with the
// request, so the server stays silent; a failure goes to console with the exception itself -
// not to Logger.ENGINE, whose engines receive Logger records
export function logFailure(label: string, err: unknown, status: number) {
  if (status >= 500) console.error(label, err);
}

/** Translates message codes of a serialized answer into the locale of the request; without an `i18nizer` the text stays as is. */
export function localizer(
  i18nizer: I18nizer | undefined,
  headers: StringStructures,
  query: StringStructures,
): (text: string) => string {
  const locale = i18nizer?.defineLocale(headers, query);
  return (text) => (text && locale ? i18nizer!.localize(text, locale) : text);
}

/**
 * Values of one request for `AomRoute.apply`. `given.body` is a ready body; without it the body is
 * read from `req` no earlier than the first \@Body in the route chain: before access checks run, the
 * stream isn't touched at all, and a route that doesn't need the body never reads it. Limit
 * resolution order: route marker (\@BodyOptions) -> `bodyLimit` -> package default.
 */
export function requestValues(
  route: AomRoute,
  { req, res }: HttpCtx,
  given: Pick<HttpContextValues, "headers" | "query" | "params"> & { body?: unknown },
  bodyLimit: number = DEFAULT_BODY_LIMIT,
): HttpContextValues {
  const body = lazy(async () => {
    const markerOptions: BodyParseOptions | undefined = route.markers[BODY_OPTIONS_MARKER];
    try {
      return await parseJsonBody(req, { limit: markerOptions?.limit ?? bodyLimit });
    } catch (err) {
      // The stream started being read and was aborted halfway through: on a keep-alive
      // connection, the unread remainder of the body would be parsed as the start of the
      // next request - the connection must close along with the response. A rejection
      // before the first read (by Content-Length or by a foreign content-type) doesn't
      // need this - the runtime drains the body on its own
      if ((err as { [BODY_UNREAD]?: true } | undefined)?.[BODY_UNREAD] && !res.headersSent) {
        res.setHeader("Connection", "close");
      }
      throw err;
    }
  });
  return {
    req,
    res,
    ctx: { req, res },
    headers: given.headers,
    query: given.query,
    params: given.params,
    body: given.body === undefined ? body : given.body,
    cookies: parseCookies(req),
    session: {},
    files: {},
  };
}

/** Status and body of an answer; its `Content-Type` is already set on the response object. */
export declare type Answer<B = string | Readable> = { status: number; body: B };

/**
 * The answer for a route result. The default type of a string is text/plain, not text/html: a
 * string returned by a handler often carries user input, and text/html would make the browser
 * execute it as markup (reflected XSS). A handler that needs another type for a string or a stream
 * sets Content-Type itself via res.setHeader before return; JSON is always application/json.
 *
 * @throws when the result can't be serialized (BigInt, cycles) - before anything is set or sent
 */
export function toAnswer(
  result: unknown,
  res: ServerResponse,
  localize: (text: string) => string,
): Answer {
  if (typeof result === "string") {
    if (!res.getHeader("Content-Type")) res.setHeader("Content-Type", "text/plain; charset=utf-8");
    return { status: 200, body: localize(result) };
  }
  // Specifically Readable (not any Stream): every real stream response in the package is a
  // readable source (files, Readable.from, custom ones)
  if (result instanceof Readable) {
    if (!res.getHeader("Content-Type")) res.setHeader("Content-Type", "application/octet-stream");
    return { status: res.statusCode, body: result };
  }
  let status = 200;
  if (result instanceof ErrorMessage) {
    status = result.status;
  } else if (result instanceof Error) {
    status = 500;
  }
  // stringify gives undefined for undefined: a route without a result answers with an empty body
  const body = localize(JSON.stringify(result) ?? "");
  res.setHeader("Content-Type", "application/json");
  return { status, body };
}

/** The answer for `toErrorResponse(err)`; `data` that can't be serialized falls back to a plain 500. */
export function toErrorAnswer(
  errorResponse: ErrorMessage,
  res: ServerResponse,
  localize: (text: string) => string,
): Answer<string> {
  try {
    return toAnswer(errorResponse, res, localize) as Answer<string>;
  } catch (writeErr) {
    console.error("Response write error:", writeErr);
    const fallback = new ServerErrorResponse(messages.SERVER_ERROR);
    return toAnswer(fallback, res, localize) as Answer<string>;
  }
}

export function parseCookies(req: IncomingMessage): Record<string, string> {
  const cookies: Record<string, string> = {};
  const cookieHeader = req.headers.cookie;

  if (cookieHeader) {
    cookieHeader.split(";").forEach((cookie) => {
      // the value may itself contain '=' (base64 tokens): split on the first one only
      const at = cookie.indexOf("=");
      const name = cookie.slice(0, at).trim();
      const value = cookie.slice(at + 1).trim();
      if (at <= 0 || !name || !value) return;
      try {
        cookies[name] = decodeURIComponent(value);
      } catch {
        // malformed %-encoding is kept as sent rather than failing the request
        cookies[name] = value;
      }
    });
  }

  return cookies;
}
