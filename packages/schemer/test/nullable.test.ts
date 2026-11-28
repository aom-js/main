import { describe, it, expect } from "vitest";
import { AomSchemas, ComponentSchema, PropertySchema, Schemer } from "@aom-js/schemer";

const schemer = new Schemer("#/components/schemas/");

describe("schemer: nullable в отрисованной схеме — по JSON Schema 2020-12 (OpenAPI 3.2)", () => {
  it("простой тип: null добавляется в type", () => {
    @ComponentSchema()
    class Simple {
      @PropertySchema.String({ nullable: true, description: "Имя" })
      name!: string | null;

      @PropertySchema.Number({ nullable: true, isOptional: true })
      age?: number | null;

      @PropertySchema.String({})
      plain!: string;
    }
    const { properties } = schemer.render(Simple);
    expect(properties!.name).toEqual({ type: ["string", "null"], description: "Имя" });
    expect(properties!.age).toEqual({ type: ["number", "null"] });
    expect(properties!.plain).toEqual({ type: "string" });
  });

  it("ссылка на схему: anyOf из ссылки и null", () => {
    @ComponentSchema()
    class Inner {
      @PropertySchema.String({})
      title!: string;
    }
    @ComponentSchema()
    class Outer {
      @PropertySchema.Type({ value: () => Inner, nullable: true, description: "Вложенное" })
      inner!: Inner | null;
    }
    const { properties } = schemer.render(Outer);
    expect(properties!.inner).toEqual({
      description: "Вложенное",
      anyOf: [{ $ref: "#/components/schemas/Inner" }, { type: "null" }],
    });
  });

  it("перечисление: null и в type, и в списке значений", () => {
    enum Status {
      Active = "active",
      Blocked = "blocked",
    }
    @ComponentSchema()
    class WithEnum {
      @PropertySchema.Enum({ value: Status, nullable: true })
      status!: Status | null;
    }
    const { properties } = schemer.render(WithEnum);
    expect(properties!.status).toEqual({ type: ["string", "null"], enum: ["active", "blocked", null] });
  });

  it("массив: пустым может быть сам массив, а не его элементы", () => {
    @ComponentSchema()
    class Tag {
      @PropertySchema.String({})
      title!: string;
    }
    @ComponentSchema()
    class WithArrays {
      @PropertySchema.String({ isArray: true, nullable: true })
      names!: string[] | null;

      @PropertySchema.Type({ value: () => Tag, isArray: true, nullable: true })
      tags!: Tag[] | null;
    }
    const { properties } = schemer.render(WithArrays);
    expect(properties!.names).toEqual({ type: ["array", "null"], items: { type: "string" } });
    expect(properties!.tags).toEqual({
      type: ["array", "null"],
      items: { $ref: "#/components/schemas/Tag" },
    });
  });

  it("дата получает вариант null, «любое значение» остаётся без типа; сырые параметры не тронуты", () => {
    @ComponentSchema()
    class Raw {
      @PropertySchema.Date({ nullable: true })
      at!: Date | null;

      @PropertySchema.Boolean({ nullable: true })
      flag!: boolean | null;

      @PropertySchema.Any({ nullable: true })
      anything!: unknown;
    }
    const schema = schemer.render(Raw);
    expect(schema.properties).toEqual({
      at: {
        oneOf: [
          { format: "date", type: "string" },
          { format: "date-time", type: "string" },
          { type: "null" },
        ],
      },
      flag: { type: ["boolean", "null"] },
      anything: {},
    });
    expect(JSON.stringify(schema)).not.toContain("nullable");
    // mapped-types, foldSchemas и codegen читают сырые параметры — в них nullable остаётся
    const { properties } = AomSchemas.checkExists(Raw)!._;
    for (const name of ["at", "flag", "anything"]) {
      expect(properties.get(name)?.schemaParams).toMatchObject({ nullable: true });
    }
  });
});
