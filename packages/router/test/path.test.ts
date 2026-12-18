import { describe, it, expect } from "vitest";
import { compilePath, matchParams } from "@aom-js/router";

describe("compilePath — the server's path grammar", () => {
  it("collects parameter names in group order and inlines validators", () => {
    const { pattern, paramNames } = compilePath("/orgs/:orgId(\\d+)/users/:userId");

    expect(paramNames).toEqual(["orgId", "userId"]);
    expect("/orgs/12/users/x".match(pattern)?.slice(1)).toEqual(["12", "x"]);
    expect(pattern.test("/orgs/ab/users/x")).toBe(false);
  });

  it("keeps the literal part of the template literal", () => {
    expect(compilePath("/file.json").pattern.test("/fileXjson")).toBe(false);
    expect(compilePath("/a+b/:id").pattern.test("/a+b/5")).toBe(true);
    expect(compilePath("/a+b/:id").pattern.test("/aab/5")).toBe(false);
  });
});

describe("matchParams — path parameters of a run without a network request", () => {
  it("gives the values the server would: only the path's names, percent-encoded", () => {
    const path = "/orgs/:orgId(\\d+)/files/:name";
    expect(matchParams(path, { orgId: "7", name: "a", admin: "1" })).toEqual({
      orgId: "7",
      name: "a",
    });

    for (const name of [
      "счёт 1",
      "50%",
      "%2e%2e",
      "a?b#c",
      "a:b",
      "a/b",
      "a/../b",
      "..\\x",
      "a\tb\n",
    ]) {
      const given = matchParams(path, { orgId: "7", name })!;
      const { pattern } = compilePath(path);
      // the same text gets through the server's own address parsing unchanged
      const { pathname } = new URL(`http://localhost/orgs/7/files/${given.name}`);
      expect(pathname.match(pattern)?.[2]).toBe(given.name);
      expect(decodeURIComponent(given.name)).toBe(name);
    }
  });

  it("refuses what no address can carry to this route", () => {
    expect(matchParams("/orgs/:orgId(\\d+)", { orgId: "x" })).toBeUndefined();
    expect(matchParams("/orgs/:orgId(\\d+)", {})).toBeUndefined();
    for (const name of ["", ".", "..", "\ud800"]) {
      expect(matchParams("/files/:name", { name }), name).toBeUndefined();
    }
    // a validator that cuts an encoded character in two
    expect(matchParams("/:a([^-]{2}):b(.+)", { a: "сч", b: "x" })).toBeUndefined();
  });

  it("keeps a slash as is where the validator allows it, unless it would change the path", () => {
    expect(matchParams("/files/:name(.+)", { name: "a/b" })).toEqual({ name: "a/b" });
    expect(matchParams("/files/:name(.+)", { name: "a/../b" })).toEqual({ name: "a%2F..%2Fb" });
    // every branch of a validator is matched whole
    expect(matchParams("/files/:name(x|[^/]+)", { name: "x/y" })).toEqual({ name: "x%2Fy" });
    // decided for each parameter on its own
    expect(matchParams("/files/:path(.+)/rev/:name", { path: "a/b", name: "c/d" })).toEqual({
      path: "a/b",
      name: "c%2Fd",
    });
    expect(matchParams("/:dir([a-z/]+)/:name", { dir: "x/y", name: "p/q" })).toEqual({
      dir: "x/y",
      name: "p%2Fq",
    });
  });
});
