import { describe, it, expect } from "vitest";
import { plainToInstance } from "class-transformer";
import { validateSync } from "class-validator";
import { JSONSchema } from "class-validator-jsonschema";
import { ComponentSchema, PartialType, PickType, PropertySchema, Schemer } from "@aom-js/schemer";

const schemer = new Schemer("#/components/schemas/");

describe("schemer: свой JSONSchema из decorators сливается со встроенным", () => {
  it("String: format из своего JSONSchema остаётся рядом с description", () => {
    @ComponentSchema()
    class Own {
      @PropertySchema.String({ description: "Дата", decorators: [JSONSchema({ format: "date" })] })
      day!: string;
    }
    expect(schemer.render(Own).properties!.day).toEqual({
      type: "string",
      format: "date",
      description: "Дата",
    });
  });

  it("Number: свои examples и иной ключ не теряются; свой ключ сильнее встроенного", () => {
    @ComponentSchema()
    class Own {
      @PropertySchema.Number({
        description: "встроенное",
        decorators: [JSONSchema({ examples: [1, 2], multipleOf: 1, description: "своё" })],
      })
      count!: number;
    }
    expect(schemer.render(Own).properties!.count).toEqual({
      type: "number",
      examples: [1, 2],
      multipleOf: 1,
      description: "своё",
    });
  });

  it("свой JSONSchema-функция получает схему уже со встроенным описанием", () => {
    @ComponentSchema()
    class Own {
      @PropertySchema.Boolean({
        description: "Флаг",
        decorators: [JSONSchema((schema) => ({ ...schema, title: `[${schema.description}]` }))],
      })
      flag!: boolean;
    }
    expect(schemer.render(Own).properties!.flag).toEqual({
      type: "boolean",
      description: "Флаг",
      title: "[Флаг]",
    });
  });

  it("потомок без своего JSONSchema не наследует описание предка", () => {
    @ComponentSchema()
    class Parent {
      @PropertySchema.String({
        description: "у предка",
        decorators: [JSONSchema({ format: "email" })],
      })
      mail!: string;
    }
    @ComponentSchema()
    class Child extends Parent {
      @PropertySchema.String({})
      declare mail: string;
    }
    expect(schemer.render(Child).properties!.mail).toEqual({ type: "string" });
  });
});

describe("schemer: PropertySchema.String({ format })", () => {
  const errorsOf = (Target: new () => object, plain: object) =>
    validateSync(plainToInstance(Target, plain)).map((error) =>
      Object.keys(error.constraints ?? {}),
    );

  it("format: date — в схеме формат и нет шаблона даты-времени", () => {
    @ComponentSchema()
    class Birth {
      @PropertySchema.String({ format: "date", description: "Дата рождения" })
      birthDate!: string;
    }
    const schema = schemer.render(Birth).properties!.birthDate;
    expect(schema).toEqual({ type: "string", format: "date", description: "Дата рождения" });
  });

  it("format: date — проверка календарной даты, значение остаётся строкой", () => {
    @ComponentSchema()
    class Birth {
      @PropertySchema.String({ format: "date" })
      birthDate!: string;
    }
    const dto = plainToInstance(Birth, { birthDate: "1990-05-01" });
    expect(validateSync(dto)).toEqual([]);
    expect(dto.birthDate).toBe("1990-05-01");

    for (const wrong of ["2026-02-30", "1990-5-1", "1990-05-01T10:00:00Z", "abc", "1990-13-01"]) {
      expect(errorsOf(Birth, { birthDate: wrong }), wrong).toEqual([["isCalendarDate"]]);
    }
    expect(errorsOf(Birth, { birthDate: 19900501 })).toEqual([["isCalendarDate", "isString"]]);
    expect(errorsOf(Birth, {})).toEqual([["isCalendarDate", "isString"]]);
  });

  it("format: date — края календаря", () => {
    @ComponentSchema()
    class Day {
      @PropertySchema.String({ format: "date" })
      day!: string;
    }
    for (const right of ["2000-02-29", "2024-02-29", "0050-01-01", "1990-12-31"]) {
      expect(errorsOf(Day, { day: right }), right).toEqual([]);
    }
    for (const wrong of [
      "1900-02-29",
      "2023-02-29",
      "2024-04-31",
      " 1990-05-01",
      "1990-05-01\n",
      "19900-05-01",
    ]) {
      expect(errorsOf(Day, { day: wrong }), JSON.stringify(wrong)).toEqual([["isCalendarDate"]]);
    }
  });

  it("PartialType и PickType сохраняют format, проверку и свой JSONSchema", () => {
    @ComponentSchema()
    class Doc {
      @PropertySchema.String({ format: "date", description: "Дата" })
      date!: string;

      @PropertySchema.Number({ decorators: [JSONSchema({ examples: [7] })] })
      pages!: number;
    }
    @ComponentSchema()
    class DocPatch extends PartialType(Doc) {}
    @ComponentSchema()
    class DocDate extends PickType(Doc, ["date"]) {}

    const patch = schemer.render(DocPatch).properties!;
    expect(patch.date).toEqual({ type: "string", format: "date", description: "Дата" });
    expect(patch.pages).toEqual({ type: "number", examples: [7] });
    expect(errorsOf(DocPatch, {})).toEqual([]);
    expect(errorsOf(DocPatch, { date: "2026-02-30" })).toEqual([["isCalendarDate"]]);
    expect(schemer.render(DocDate).properties!.date).toEqual({
      type: "string",
      format: "date",
      description: "Дата",
    });
    expect(errorsOf(DocDate, { date: "2026-02-30" })).toEqual([["isCalendarDate"]]);
  });

  it("свой message достаётся и проверке даты", () => {
    @ComponentSchema()
    class Day {
      @PropertySchema.String({ format: "date", message: "Неверная дата" })
      day!: string;
    }
    const [error] = validateSync(plainToInstance(Day, { day: "2026-02-30" }));
    expect(error.constraints).toEqual({ isCalendarDate: "Неверная дата" });
  });

  it("isArray + format: date — items.format и проверка каждого элемента", () => {
    @ComponentSchema()
    class Days {
      @PropertySchema.String({ format: "date", isArray: true })
      days!: string[];
    }
    expect(schemer.render(Days).properties!.days).toEqual({
      type: "array",
      items: { type: "string", format: "date" },
    });
    expect(errorsOf(Days, { days: ["2024-02-29", "2024-03-01"] })).toEqual([]);
    expect(errorsOf(Days, { days: ["2024-02-29", "2023-02-29"] })).toEqual([["isCalendarDate"]]);
  });

  it("nullable и isOptional с format: date", () => {
    @ComponentSchema()
    class Maybe {
      @PropertySchema.String({ format: "date", nullable: true })
      day!: string | null;

      @PropertySchema.String({ format: "date", isOptional: true })
      until?: string;
    }
    const { properties, required } = schemer.render(Maybe);
    expect(properties!.day).toEqual({ type: ["string", "null"], format: "date" });
    expect(required).toBeUndefined();
    expect(errorsOf(Maybe, { day: null })).toEqual([]);
    expect(errorsOf(Maybe, { day: "2026-02-30" })).toEqual([["isCalendarDate"]]);
  });

  it("другой формат — только запись в схему, без своей проверки", () => {
    @ComponentSchema()
    class Contact {
      @PropertySchema.String({ format: "email" })
      mail!: string;
    }
    expect(schemer.render(Contact).properties!.mail).toEqual({ type: "string", format: "email" });
    expect(errorsOf(Contact, { mail: "не почта" })).toEqual([]);
  });
});
