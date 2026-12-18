/**
 * A path parameter in a route template: `:name` or `:name(validator)`. The only definition of
 * the grammar: the server of `@aom-js/api` compiles routes with it (`compilePath`), its `invoke`
 * checks parameters with it (`matchParams`), the probe runner of `@aom-js/router/testing` fills
 * addresses with it.
 */
export const PATH_PARAM = /:([^/()]+)(?:\(([^)]+)\))?/;

// a parameter, or a regexp metacharacter sitting in the literal part of the path
const PATH_TOKEN = new RegExp(`${PATH_PARAM.source}|${/[.*+?^${}()|[\]\\]/.source}`, "g");

/**
 * Compiles a path template into one anchored regexp plus the parameter names, in the order their
 * capture groups appear: `/orgs/:orgId(\d+)/users/:userId` becomes
 * `/^\/orgs\/(\d+)\/users\/([^\/]+)$/` and `["orgId", "userId"]`.
 *
 * A parameter's own validator pattern is inlined into the route pattern, so a value that does not
 * satisfy it makes the whole path miss this route - there is deliberately no second per-parameter
 * check after the match (it could never fire).
 *
 * Everything that is not a parameter is literal path text and gets escaped, so a route template
 * stays a path rather than a regexp of its own: `/file.json` matches only `/file.json`, not
 * `/fileXjson`. A parameter's validator is the one place where regexp syntax is
 * meant literally, and the alternation lets that branch win before the escaping one.
 */
export function compilePath(path: string): { pattern: RegExp; paramNames: string[] } {
  const paramNames: string[] = [];
  const pattern = path.replace(PATH_TOKEN, (whole, name?: string, validator?: string) => {
    // second branch: a regexp metacharacter sitting in the literal part of the path
    if (name === undefined) return `\\${whole}`;

    paramNames.push(name);
    return `(${validator ?? "[^/]+"})`;
  });

  return { pattern: new RegExp(`^${pattern}$`), paramNames };
}

/**
 * Path parameters as the server would hand them to the route `path`, for a run without a network
 * request. `params` are plain values; they are put into an address, and the address goes the way of
 * a request: URL parsing, then the template's pattern. So only the template's own names come back,
 * percent-encoded where an address requires it (`/` - unless the parameter's validator takes it as is).
 *
 * @returns `undefined` when no address carries these values to the route: a parameter is missing,
 * fails its validator, or is a step of the path itself (`.`, `..`). Also where the pattern splits
 * the address another way: two parameters in one path whose validators both take a `/`
 */
export function matchParams(
  path: string,
  params: Record<string, unknown>,
): Record<string, string> | undefined {
  const { pattern, paramNames } = compilePath(path);
  if (paramNames.some((name) => typeof params[name] !== "string")) return undefined;

  const url = new URL("http://localhost");
  url.pathname = path.replace(
    new RegExp(PATH_PARAM, "g"),
    (_, name: string, validator?: string) => {
      const value = params[name] as string;
      // a slash stays where the validator takes it and it doesn't make a step of the path
      const plain =
        validator &&
        new RegExp(`^(?:${validator})$`).test(value) &&
        !/(^|\/)\.\.?(\/|$)/.test(value);
      // what URL would change or drop instead of encoding is encoded by hand
      return value.replace(plain ? /[%\\\t\n\r]/g : /[%\\\t\n\r/]/g, (char) =>
        encodeURIComponent(char),
      );
    },
  );
  const match = url.pathname.match(pattern);
  if (!match || paramNames.some((name, at) => decode(match[at + 1]) !== params[name])) {
    return undefined;
  }
  return Object.fromEntries(paramNames.map((name, at) => [name, match[at + 1]]));
}

/** `undefined` for a text cut in the middle of an encoded character. */
function decode(text: string): string | undefined {
  try {
    return decodeURIComponent(text);
  } catch {
    return undefined;
  }
}
