import { describe, it, expect } from "vitest";
import { Controller, Get, OpenApi, Responses, Router } from "@aom-js/router";
import { ComponentSchema, PropertySchema, Schemer } from "@aom-js/schemer";
import {
  ConflictResponse,
  ErrorIssue,
  ErrorMessage,
  ErrorRef,
  SafeData,
  WrongDataResponse,
} from "@aom-js/api";

const schemer = new Schemer(OpenApi.refPointerPrefix);
const ref = (name: string) => ({ $ref: `${OpenApi.refPointerPrefix}${name}` });

// ни на одном уровне нет ключа target — копии присланного объекта
const keysDeep = (value: unknown): string[] =>
  value && typeof value === "object"
    ? Object.entries(value).flatMap(([key, inner]) => [key, ...keysDeep(inner)])
    : [];

describe("ErrorIssue: данные ошибки — список замечаний", () => {
  it("в описании API data ошибки — массив ссылок на ErrorIssue, children ссылается на себя", () => {
    @Controller()
    class Failing {
      @Get("/fail")
      @Responses(WrongDataResponse.JSONSchema())
      static async fail() {}
    }
    const docs = new OpenApi({ title: "t", version: "1" });
    new Router(Failing, docs);
    const schemas = docs.toJSON().components!.schemas!;

    expect(schemas.WrongDataResponse).toMatchObject({
      properties: { data: { type: "array", items: ref("ErrorIssue") } },
    });
    expect(schemas.ErrorIssue).toMatchObject({
      properties: {
        property: { type: "string" },
        message: { type: "string" },
        children: { type: "array", items: ref("ErrorIssue") },
        refs: { type: "array", items: ref("ErrorRef") },
      },
    });
    expect((schemas.ErrorIssue as { required?: string[] }).required ?? []).toEqual([]);
    expect(schemas.ErrorRef).toMatchObject({ required: ["type", "id"] });
  });

  it("неверное тело: вложенные замечания без target на любом уровне", async () => {
    @ComponentSchema()
    class Address {
      @PropertySchema.String({ minLength: 3 })
      city!: string;
    }
    @ComponentSchema()
    class Person {
      @PropertySchema.String({})
      name!: string;

      @PropertySchema.Type({ value: () => Address })
      address!: Address;
    }
    const error: WrongDataResponse = await SafeData(Person)({ name: 1, address: { city: "x" } }).then(
      () => undefined,
      (thrown: WrongDataResponse) => thrown,
    );
    const { data } = JSON.parse(JSON.stringify(error)) as { data: ErrorIssue[] };

    expect(keysDeep(data)).not.toContain("target");
    expect(data).toEqual([
      { property: "name", value: 1, constraints: { isString: expect.any(String) }, children: [] },
      {
        property: "address",
        value: { city: "x" },
        children: [{ property: "city", value: "x", constraints: { minLength: expect.any(String) }, children: [] }],
      },
    ]);
    // сам список замечаний проходит проверку собственной схемой
    @ComponentSchema()
    class Issues {
      @PropertySchema.Type({ value: () => ErrorIssue, isArray: true })
      data!: ErrorIssue[];
    }
    expect(schemer.validate(Issues, { data }).errors).toEqual([]);
  });

  it("наследник замечания: свои поля вместе с родительскими", () => {
    @ComponentSchema({ description: "Сколько мест освободить" })
    class ReleaseIssue extends ErrorIssue {
      @PropertySchema.Number({ description: "Сколько мест освободить" })
      release!: number;
    }
    const schema = schemer.render(ReleaseIssue);
    expect(Object.keys(schema.properties!).sort()).toEqual(
      ["children", "constraints", "message", "property", "refs", "release", "value"].sort(),
    );
    expect(schema.required).toEqual(["release"]);
  });

  it("наследник ошибки с типизированным data: схема и тело ответа", () => {
    @ComponentSchema()
    class SeatsIssue extends ErrorIssue {
      @PropertySchema.Number({})
      release!: number;
    }
    @ComponentSchema({ description: "Нужно освободить места" })
    class SeatsConflict extends ConflictResponse {
      @PropertySchema.Type({ value: () => SeatsIssue, isArray: true })
      declare data: SeatsIssue[];
    }
    const schema = schemer.render(SeatsConflict);
    expect(schema.properties!.data).toMatchObject({ type: "array", items: ref("SeatsIssue") });
    // data в required не попадает, хотя у наследника оно объявлено обязательным: потомок
    // не может сделать обязательным свойство, необязательное у предка
    expect(schema.required).toEqual(["status", "message"]);

    // конструктор наследника принимает ErrorIssue[]: литерал с новым полем передаётся приведением
    const issues = [{ release: 2 } as SeatsIssue];
    const body = JSON.parse(JSON.stringify(new SeatsConflict("APP:SEATS", issues)));
    expect(body).toEqual({ message: "APP:SEATS", status: 409, data: [{ release: 2 }] });
  });

  it("тело ошибки: замечание с текстом и записями; без данных ключа data нет", () => {
    const refs: ErrorRef[] = [{ type: "Currency", id: "42" }];
    const issue: ErrorIssue = { property: "currencyId", value: "42", message: "APP:IN_USE", refs };
    expect(JSON.parse(JSON.stringify(new ErrorMessage("APP:CONFLICT", 409, [issue])))).toEqual({
      message: "APP:CONFLICT",
      status: 409,
      data: [issue],
    });
    expect(JSON.parse(JSON.stringify(new ErrorMessage("APP:PLAIN")))).toEqual({
      message: "APP:PLAIN",
      status: 500,
    });
  });
});
