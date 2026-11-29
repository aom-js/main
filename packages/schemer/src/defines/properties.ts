import {
  Allow,
  IsBoolean,
  IsDate,
  IsDefined,
  IsEnum,
  IsNumber,
  IsOptional,
  IsString,
} from "class-validator";
import {
  Matches,
  Max,
  MaxDate,
  MaxLength,
  Min,
  MinDate,
  MinLength,
  ValidateNested,
  ValidateBy,
  ValidationOptions,
  buildMessage,
} from "class-validator";
import { Exclude, Transform, Type } from "class-transformer";
import { InstanceTarget, Property, ExecutionPhase } from "@aom-js/core";
import { JSONSchema } from "class-validator-jsonschema";
//
import { CommonDescriptionsProperties, ConnectionSchema, SchemaTypes } from "./types";
import { AomSchemas } from "./module";
import { IsNullable } from "./helpers";

// descriptor decorators used to describe structure
export function decorateProperty(
  decorators: unknown[],
  target: InstanceTarget,
  property: Property | undefined,
) {
  Reflect.decorate(decorators.filter(Boolean) as PropertyDecorator[], target, property as Property);
}

// check that no decorator has already been added to this property
function checkExistsSchemaParams($: AomSchemas) {
  if ($.schemaParams) {
    throw new Error(`${$._.target.name}.${String($._.property)} already has defined schema params`);
  }
  // no error — add it to the set
  // property is always set here: this is only called from AomSchemas.propertyDecorator
  $._.root.properties.add($._.property!);
}

// for factories whose main validator lets `undefined` through (Allow, ValidateNested): reject a
// missing value exactly when class-validator-jsonschema lists the property in `required` — that is,
// neither isOptional nor nullable (both are conditional validation). hidden values never arrive
// from input (Exclude drops them in plainToInstance), so they are not required either
function requiredGuard(params: CommonDescriptionsProperties) {
  if (params.isOptional || params.nullable || params.hidden) return undefined;
  return IsDefined({ groups: params.groups, always: params.always });
}

// class-transformer runs Transforms in the decorators array's order: put this one after
// params.decorators so it coerces what the user's transforms produced (e.g. "1,2" split into
// ["1", "2"]), element-wise for arrays; undefined, and null when nullable, are left as is
function coercion(params: CommonDescriptionsProperties, convert: (value: unknown) => unknown) {
  const one = (item: unknown) =>
    item === undefined || (params.nullable && item === null) ? item : convert(item);
  return Transform(({ value }) =>
    params.isArray && Array.isArray(value) ? value.map(one) : one(value),
  );
}

// the library's SchemaObject (openapi3-ts), taken from JSONSchema so schemer needs no extra dependency
type Schema = Exclude<
  Parameters<typeof JSONSchema>[0],
  ((...args: never[]) => unknown) | { $ref: string }
>;

// `over` wins; its undefined keys are skipped and `items` is merged one level deep (isArray + format)
function mergeSchemas(base: Schema, over: Schema): Schema {
  const defined = Object.fromEntries(
    Object.entries(over).filter(([, value]) => value !== undefined),
  );
  return defined.items
    ? { ...base, ...defined, items: { ...base.items, ...defined.items } }
    : { ...base, ...defined };
}

// class-validator-jsonschema keeps one JSONSchema per property and the later one overwrites it.
// Reflect.decorate applies from the end, so this built-in one runs after params.decorators: it
// merges the property's own JSONSchema in (own keys win; an own function gets the schema with the
// built-in already applied). The metadata key is private to the library — found by its name; only
// own metadata counts, so a redeclared property does not pick up its ancestor's JSONSchema
function builtinSchema(schema: Schema): PropertyDecorator {
  return (target, property) => {
    const keys = Reflect.getOwnMetadataKeys(target.constructor, property);
    const key = keys.find(
      (item) =>
        typeof item === "symbol" && item.description === "class-validator-jsonschema:JSONSchema",
    );
    const own = key && Reflect.getOwnMetadata(key, target.constructor, property);
    JSONSchema(
      typeof own === "function"
        ? (source, options) => own(mergeSchemas(source, schema), options)
        : mergeSchemas(schema, own ?? {}),
    )(target, property as string); // the library types the key as string; Reflect metadata takes a symbol too
  };
}

const CALENDAR_DATE = /^\d{4}-\d{2}-\d{2}$/;

// a real calendar date as `YYYY-MM-DD`: a date-only ISO string parses as UTC midnight, so an
// impossible day (2026-02-30) is either invalid or rolls over and no longer prints back as itself
function IsCalendarDate(options?: ValidationOptions): PropertyDecorator {
  return ValidateBy(
    {
      name: "isCalendarDate",
      validator: {
        validate: (value) => {
          if (typeof value !== "string" || !CALENDAR_DATE.test(value)) return false;
          const date = new Date(value);
          return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
        },
        defaultMessage: buildMessage(
          (eachPrefix) => `${eachPrefix}$property must be a calendar date in the YYYY-MM-DD format`,
          options,
        ),
      },
    },
    options,
  );
}

// only unambiguous inputs become booleans; anything else stays as is for IsBoolean to reject
const BOOLEAN_INPUTS = new Map<unknown, boolean>([
  [true, true],
  ["true", true],
  ["1", true],
  [false, false],
  ["false", false],
  ["0", false],
]);

/** Parameters for `PropertySchema.String`. */
declare interface StringDescriptionsProperties extends CommonDescriptionsProperties {
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  /**
   * JSON Schema `format` of the string (`items.format` with `isArray`). `"date"` is also validated:
   * a real calendar date as `YYYY-MM-DD` (rule `isCalendarDate`), the value stays a string. Any other
   * format (`date-time`, `email`, `uri`…) is only written to the schema. `message` covers this check
   * too. An own `JSONSchema({ format })` in `decorators` wins over this parameter in the schema only.
   */
  format?: string;
  default?: string;
}

/**
 * String property: `IsString` plus `MaxLength`/`MinLength`/`Matches` when given, and the usual
 * `IsOptional`/`IsNullable`/`Exclude`/`JSONSchema` set. `pattern` is applied as a `Matches` validator
 * and reaches the rendered JSON Schema through it (`pattern`, `items.pattern` with `isArray`).
 * `format: "date"` adds the `isCalendarDate` validator (see `StringDescriptionsProperties.format`).
 */
const _String = (params: StringDescriptionsProperties = {}): PropertyDecorator => {
  //
  return AomSchemas.propertyDecorator(($) => {
    checkExistsSchemaParams($);
    $.schemaName = SchemaTypes.STRING;
    $.schemaParams = params;

    const { originInstance, property } = $._;

    const decorators = [
      IsString({
        each: params.isArray,
        message: params.message,
        groups: params.groups,
        always: params.always,
      }),
      params.isOptional ? IsOptional() : undefined,
      params.maxLength != null ? MaxLength(params.maxLength, { each: params.isArray }) : undefined,
      params.minLength != null ? MinLength(params.minLength, { each: params.isArray }) : undefined,
      params.pattern ? Matches(new RegExp(params.pattern), { each: params.isArray }) : undefined,
      params.format === "date"
        ? IsCalendarDate({
            each: params.isArray,
            message: params.message,
            groups: params.groups,
            always: params.always,
          })
        : undefined,
      params.nullable ? IsNullable() : undefined,
      params.hidden ? Exclude() : undefined,
      builtinSchema({
        description: params.description,
        deprecated: params.deprecated,
        nullable: params.nullable,
        default: params.default,
        examples: params.examples,
        readOnly: params.readOnly,
        ...(params.format &&
          (params.isArray ? { items: { format: params.format } } : { format: params.format })),
      }),
      ...(params.decorators || []), // append the extra decorators
    ];

    // apply the resulting decorators
    decorateProperty(decorators, originInstance, property);
  }, ExecutionPhase.LAST);
};

/** Parameters for `PropertySchema.Number`. */
declare interface NumberDescriptionsProperties extends CommonDescriptionsProperties {
  minValue?: number;
  maxValue?: number;
  maxDecimalPlaces?: number;
  default?: number;
}

/**
 * Number property: `IsNumber` plus `Max`/`Min` when given, and the usual optional/nullable/hidden
 * set. Also applies a `Transform` that coerces the input to `Number(value)` (`undefined` stays as is,
 * `null` too when `nullable`) before validation. The coercion runs after the transforms in
 * `params.decorators` and, with `isArray`, element by element — so a splitter such as
 * `TransformToArray()` turns `?ids=1,2` into `[1, 2]`.
 */
const _Number = (params: NumberDescriptionsProperties = {}) => {
  //
  return AomSchemas.propertyDecorator(($) => {
    checkExistsSchemaParams($);
    $.schemaName = SchemaTypes.NUMBER;
    $.schemaParams = params;

    const { originInstance, property } = $._;

    const decorators = [
      IsNumber(
        { maxDecimalPlaces: params.maxDecimalPlaces },
        {
          each: params.isArray,
          message: params.message,
          groups: params.groups,
          always: params.always,
        },
      ),
      params.isOptional ? IsOptional() : undefined,
      params.maxValue != null ? Max(params.maxValue, { each: params.isArray }) : undefined,
      params.minValue != null ? Min(params.minValue, { each: params.isArray }) : undefined,
      params.nullable ? IsNullable() : undefined,
      params.hidden ? Exclude() : undefined,
      builtinSchema({
        description: params.description,
        deprecated: params.deprecated,
        nullable: params.nullable,
        default: params.default,
        examples: params.examples,
        readOnly: params.readOnly,
      }),
      ...(params.decorators || []), // append the extra decorators
      coercion(params, Number),
    ];

    // apply the resulting decorators
    decorateProperty(decorators, originInstance, property);
  }, ExecutionPhase.LAST);
};

/** Parameters for `PropertySchema.Boolean`. */
declare interface BooleanDescriptionsProperties extends CommonDescriptionsProperties {
  default?: boolean;
}

/**
 * Boolean property: `IsBoolean` plus the usual optional/nullable/hidden set. The applied `Transform`
 * turns `"true"`/`"1"` into `true` and `"false"`/`"0"` into `false`, keeps actual booleans, and leaves
 * anything else as is so `IsBoolean` rejects it (`"yes"`, `""`, `"TRUE"`). Like `Number`, it runs
 * after `params.decorators` and element by element with `isArray`.
 */
const _Boolean = (params: BooleanDescriptionsProperties = {}) => {
  //
  return AomSchemas.propertyDecorator(($) => {
    checkExistsSchemaParams($);
    $.schemaName = SchemaTypes.BOOLEAN;
    $.schemaParams = params;

    const { originInstance, property } = $._;

    const decorators = [
      IsBoolean({
        each: params.isArray,
        message: params.message,
        groups: params.groups,
        always: params.always,
      }),
      params.isOptional ? IsOptional() : undefined,
      params.nullable ? IsNullable() : undefined,
      params.hidden ? Exclude() : undefined,
      builtinSchema({
        description: params.description,
        deprecated: params.deprecated,
        nullable: params.nullable,
        default: params.default,
        examples: params.examples,
        readOnly: params.readOnly,
      }),
      ...(params.decorators || []), // append the extra decorators
      coercion(params, (value) => BOOLEAN_INPUTS.get(value) ?? value),
    ];

    // apply the resulting decorators
    decorateProperty(decorators, originInstance, property);
  }, ExecutionPhase.LAST);
};

/** Parameters for `PropertySchema.Any`. */
declare interface AnyDescriptionsProperties extends CommonDescriptionsProperties {
  default?: any;
}
// any type
/**
 * Unvalidated property: `Allow(...)` plus the usual optional/nullable/hidden set — accepts any value.
 * Unless `isOptional`, `nullable` or `hidden`, the value must be present: `IsDefined` is added, as for `Type`.
 */
const _Any = (params: AnyDescriptionsProperties = {}) => {
  //
  return AomSchemas.propertyDecorator(($) => {
    checkExistsSchemaParams($);
    $.schemaName = SchemaTypes.ANY;
    $.schemaParams = params;

    const { originInstance, property } = $._;

    const decorators = [
      Allow({
        each: params.isArray,
        message: params.message,
        groups: params.groups,
        always: params.always,
      }),
      requiredGuard(params),
      params.isOptional ? IsOptional() : undefined,
      params.nullable ? IsNullable() : undefined,
      params.hidden ? Exclude() : undefined,
      builtinSchema({
        description: params.description,
        deprecated: params.deprecated,
        nullable: params.nullable,
        default: params.default,
        examples: params.examples,
        readOnly: params.readOnly,
      }),
      ...(params.decorators || []), // append the extra decorators
    ];

    // apply the resulting decorators
    decorateProperty(decorators, originInstance, property);
  }, ExecutionPhase.LAST);
};

type EnumLike = Record<string, string | number>;

/** Parameters for `PropertySchema.Enum`. `value` is the actual TS enum object. */
declare interface EnumDescriptionsProperties<
  T extends EnumLike,
> extends CommonDescriptionsProperties {
  value: T;
  default?: T[keyof T];
  // name of the enum for the generated code (codegen); doesn't appear in the JSON Schema
  /** Name to use for the generated `enum` in `@aom-js/codegen` output; never appears in the rendered JSON Schema. */
  enumName?: string;
}

/**
 * Enum property: `IsEnum(params.value, ...)` plus the usual optional/nullable/hidden set.
 */
const _Enum = <T extends EnumLike>(params: EnumDescriptionsProperties<T>) => {
  //
  //
  return AomSchemas.propertyDecorator(($) => {
    checkExistsSchemaParams($);
    $.schemaName = SchemaTypes.ENUM;
    $.schemaParams = params;

    const { originInstance, property } = $._;

    const decorators = [
      IsEnum(params.value, {
        each: params.isArray,
        message: params.message,
        groups: params.groups,
        always: params.always,
      }),
      params.isOptional ? IsOptional() : undefined,
      params.nullable ? IsNullable() : undefined,
      params.hidden ? Exclude() : undefined,
      builtinSchema({
        description: params.description,
        deprecated: params.deprecated,
        nullable: params.nullable,
        default: params.default,
        examples: params.examples,
        readOnly: params.readOnly,
      }),
      ...(params.decorators || []), // append the extra decorators
    ];

    // apply the resulting decorators
    decorateProperty(decorators, originInstance, property);
  }, ExecutionPhase.LAST);
};

/** Parameters for `PropertySchema.Date`. */
declare interface DateDescriptionsProperties extends CommonDescriptionsProperties {
  minDate?: Date;
  maxDate?: Date;
  default?: Date;
}

/**
 * Date property: `IsDate` plus `MaxDate`/`MinDate` when given, and the usual optional/nullable/hidden
 * set. Renders as `{oneOf: [{format:"date",type:"string"}, {format:"date-time",type:"string"}]}`
 * (the same shape as `SCALAR_TYPE_SCHEMAS.date`). Applies a `Transform` that turns the input into
 * `new Date(value)` (or `null` when `nullable` and the input is `null`).
 */
const _Date = (params: DateDescriptionsProperties = {}) => {
  //
  //
  return AomSchemas.propertyDecorator(($) => {
    checkExistsSchemaParams($);
    $.schemaName = SchemaTypes.DATE;
    $.schemaParams = params;

    const { originInstance, property } = $._;

    const decorators = [
      IsDate({
        each: params.isArray,
        message: params.message,
        groups: params.groups,
        always: params.always,
      }),
      params.maxDate != null ? MaxDate(params.maxDate, { each: params.isArray }) : undefined,
      params.minDate != null ? MinDate(params.minDate, { each: params.isArray }) : undefined,
      params.isOptional ? IsOptional() : undefined,
      params.nullable ? IsNullable() : undefined,
      params.hidden ? Exclude() : undefined,
      builtinSchema({
        description: params.description,
        deprecated: params.deprecated,
        nullable: params.nullable,
        default: params.default,
        examples: params.examples,
        readOnly: params.readOnly,
      }),
      Transform(({ value }) => {
        if (params.nullable && value === null) return null;
        return new Date(value);
      }),
      ...(params.decorators || []), // append the extra decorators
    ];

    // apply the resulting decorators
    decorateProperty(decorators, originInstance, property);
  }, ExecutionPhase.LAST);
};

/**
 * Parameters for `PropertySchema.Type`. `value` is a lazy reference (`() => Class`), so two
 * components can reference each other regardless of declaration order.
 */
declare interface TypeDescriptionsProperties extends CommonDescriptionsProperties {
  value: ConnectionSchema;
}

/**
 * Reference to another `\@ComponentSchema` class: `Type(params.value)` (class-transformer) plus
 * `ValidateNested` and the usual optional/nullable/hidden set — but no `default`/`examples` in the
 * rendered JSON Schema (`TypeDescriptionsProperties` declares neither field). `ValidateNested` lets a
 * missing value through, so a property that is neither `isOptional`, `nullable` nor `hidden` (i.e.
 * listed in `required`) also gets `IsDefined`, which renders as `not: {type: "null"}`. Also registers the
 * property in `AomSchemas.connections`, which is how `SchemasCollector` and `foldSchemas` discover
 * the `$ref` graph without re-scanning every property.
 */
const _Type = (params: TypeDescriptionsProperties) => {
  //
  return AomSchemas.propertyDecorator(($) => {
    checkExistsSchemaParams($);
    $.schemaParams = params;
    $.schemaName = SchemaTypes.TYPE;
    // register a connection on this property based on the type's value
    const { originInstance, property } = $._;

    $._.root.connections.set(property!, params.value);

    const decorators = [
      Type(params.value),
      ValidateNested({
        each: params.isArray,
        message: params.message,
        groups: params.groups,
        always: params.always,
      }),
      requiredGuard(params),
      params.isOptional ? IsOptional() : undefined,
      params.nullable ? IsNullable() : undefined,
      params.hidden ? Exclude() : undefined,
      builtinSchema({
        description: params.description,
        deprecated: params.deprecated,
        nullable: params.nullable,
        readOnly: params.readOnly,
      }),
      ...(params.decorators || []), // append the extra decorators
    ];

    // apply the resulting decorators
    decorateProperty(decorators, originInstance, property);
  }, ExecutionPhase.LAST);
};

/**
 * Flat, class-validator-style property decorators, one factory per scalar shape:
 * `String`/`Number`/`Boolean`/`Date`/`Enum`/`Any`/`Type`.
 *
 * Each factory queues a class-validator/class-transformer/`JSONSchema` decorator set at
 * `ExecutionPhase.LAST` — nothing runs until the owning class is decorated with `\@ComponentSchema()`,
 * which flushes the queue (see `ComponentSchema`). Until then `PropertySchema.*` on a class is inert:
 * no validator is attached, nothing renders, and the property is invisible to `Schemer`.
 *
 * The raw params object passed to a factory is also kept verbatim on the property's metadata node
 * (`AomSchemas.schemaParams`). That raw copy, not the decorators it produced, is what powers
 * mapped-types (`PartialType`/`PickType`/`OmitType`/`IntersectionType`) and `foldSchemas` (the
 * distribution format consumed by `@aom-js/codegen`).
 *
 * @example
 * ```ts
 * import { ComponentSchema, PropertySchema } from "@aom-js/schemer";
 *
 * enum Status {
 *   Active = "active",
 *   Blocked = "blocked",
 * }
 *
 * \@ComponentSchema({ description: "User" })
 * class UserDto {
 *   \@PropertySchema.String({ minLength: 2, maxLength: 50, description: "Name" })
 *   name!: string;
 *
 *   \@PropertySchema.Number({ isOptional: true, minValue: 1 })
 *   age?: number;
 *
 *   \@PropertySchema.Enum({ value: Status, isOptional: true })
 *   status?: Status;
 *
 *   \@PropertySchema.Type({ value: () => AddressDto, isOptional: true })
 *   address?: AddressDto;
 * }
 *
 * \@ComponentSchema()
 * class AddressDto {
 *   \@PropertySchema.String({})
 *   city!: string;
 * }
 * ```
 */
export const PropertySchema = {
  [SchemaTypes.STRING]: _String,
  [SchemaTypes.NUMBER]: _Number,
  [SchemaTypes.DATE]: _Date,
  [SchemaTypes.BOOLEAN]: _Boolean,
  [SchemaTypes.ENUM]: _Enum,
  [SchemaTypes.ANY]: _Any,
  [SchemaTypes.TYPE]: _Type,
};
