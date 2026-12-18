import { ErrorMessage } from "../responses";
import { type IErrorData } from "../responses/types";

// Wire format of the Model Context Protocol over Streamable HTTP: reading one JSON-RPC message and
// telling which of the two supported revisions it speaks. The module is internal: the package
// exports only the version constants from it.

/** Revision where every request carries its version itself, without a handshake. */
export const MCP_VERSION = "2026-07-28";

/** Revision that starts with `initialize`; most clients still open with it. */
export const MCP_HANDSHAKE_VERSION = "2025-11-25";

const META = "io.modelcontextprotocol/";
const VERSION_KEY = `${META}protocolVersion`;
const CAPABILITIES_KEY = `${META}clientCapabilities`;
export const SERVER_INFO_KEY = `${META}serverInfo`;

export enum RpcCode {
  InvalidRequest = -32600,
  MethodNotFound = -32601,
  InvalidParams = -32602,
  HeaderMismatch = -32020,
  UnsupportedVersion = -32022,
}

declare type MessageId = string | number;
declare type Headers = Record<string, string | string[]>;

/** One incoming message; without an `id` it is a notification and gets no result. */
export declare interface RpcMessage {
  id?: MessageId;
  method: string;
  params: Record<string, unknown>;
  /** Speaks `MCP_VERSION`; otherwise — `MCP_HANDSHAKE_VERSION`. */
  isModern: boolean;
}

/** A JSON-RPC error: `Server` answers with `status` and the error envelope instead of the usual one. */
export class RpcError extends ErrorMessage {
  constructor(
    status: number,
    private code: RpcCode,
    message: string,
    private id?: MessageId,
    private details?: unknown,
  ) {
    super(message, status);
  }

  toJSON(): IErrorData {
    const { code, message, details } = this;
    const envelope: unknown = {
      jsonrpc: "2.0",
      id: this.id ?? null,
      error: { code, message, data: details },
    };
    return envelope as IErrorData;
  }
}

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Checks the body and headers of one POST.
 *
 * @throws {RpcError} 400, when it is not a single JSON-RPC message, its version is not supported, or
 * its headers disagree with its body
 */
export function readMessage(body: unknown, headers: Headers): RpcMessage {
  if (!isObject(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
    throw new RpcError(400, RpcCode.InvalidRequest, "A single JSON-RPC 2.0 message is expected");
  }
  const { method, params = {} } = body;
  const id = body.id as MessageId | undefined;
  if (id !== undefined && typeof id !== "string" && !Number.isInteger(id)) {
    throw new RpcError(400, RpcCode.InvalidRequest, "`id` must be a string or an integer");
  }
  if (!isObject(params)) {
    throw new RpcError(400, RpcCode.InvalidParams, "`params` must be an object", id);
  }

  const inHeader = headers["mcp-protocol-version"];
  const meta = isObject(params._meta) ? params._meta : {};
  // the handshake is what sets the version of the old revision, so nothing is compared before it
  const isModern =
    method !== "initialize" &&
    [meta[VERSION_KEY] ?? MCP_HANDSHAKE_VERSION, inHeader ?? MCP_HANDSHAKE_VERSION].some(
      (version) => version !== MCP_HANDSHAKE_VERSION,
    );
  if (isModern) {
    checkVersion(id, meta, headers);
    // what else a request must carry is not asked of a notification: nobody reads it
    if (id !== undefined) checkRequest(id, method, params, meta, headers);
  }
  return { id, method, params, isModern };
}

function checkVersion(id: MessageId | undefined, meta: Record<string, unknown>, headers: Headers) {
  const inHeader = headers["mcp-protocol-version"];
  const requested = meta[VERSION_KEY] ?? inHeader;
  if (meta[VERSION_KEY] !== undefined) {
    compare("MCP-Protocol-Version", inHeader, meta[VERSION_KEY], id);
  }
  if (requested !== MCP_VERSION) {
    const supported = [MCP_VERSION, MCP_HANDSHAKE_VERSION];
    const text = "Unsupported protocol version";
    throw new RpcError(400, RpcCode.UnsupportedVersion, text, id, { supported, requested });
  }
}

function checkRequest(
  id: MessageId,
  method: string,
  params: Record<string, unknown>,
  meta: Record<string, unknown>,
  headers: Headers,
) {
  if (meta[VERSION_KEY] === undefined || !isObject(meta[CAPABILITIES_KEY])) {
    const text = `\`_meta\` must carry ${VERSION_KEY} and ${CAPABILITIES_KEY}`;
    throw new RpcError(400, RpcCode.InvalidParams, text, id);
  }
  compare("Mcp-Method", headers["mcp-method"], method, id);
  if (method === "tools/call") compare("Mcp-Name", headers["mcp-name"], params.name, id);
}

/** A proxy may have let the request through by its headers, so they must say the same as the body. */
function compare(
  name: string,
  header: string | string[] | undefined,
  value: unknown,
  id?: MessageId,
) {
  const [, encoded] = /^=\?base64\?(.*)\?=$/.exec(String(header)) ?? [];
  const given = encoded === undefined ? header : Buffer.from(encoded, "base64").toString("utf8");
  if (given !== value) {
    const text = `Header mismatch: ${name} is missing or differs from the body`;
    throw new RpcError(400, RpcCode.HeaderMismatch, text, id);
  }
}
