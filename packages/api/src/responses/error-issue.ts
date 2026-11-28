import { ComponentSchema, PropertySchema } from "@aom-js/schemer";
//
import { messages } from "../constants";

/** A record an {@link ErrorIssue} is about: the name of its component schema and its id. */
@ComponentSchema({ description: messages.API_ERROR_REF })
export class ErrorRef {
  @PropertySchema.String({ description: messages.API_ERROR_REF_TYPE })
  type!: string;

  @PropertySchema.String({ description: messages.API_ERROR_REF_ID })
  id!: string;
}

/**
 * One remark of an error response — the element of `ErrorMessage.data`. The first four fields
 * are class-validator's `ValidationError` as is (a `400` from `SafeData` carries them), so a
 * client reads validation errors and application errors the same way; `message` and `refs` are
 * for remarks no validation rule produced.
 *
 * An application that needs one more fact extends the class and declares the error's `data`
 * with it on the route.
 *
 * @example
 * ```ts
 * import { ComponentSchema, PropertySchema } from "@aom-js/schemer";
 * import { ConflictResponse, ErrorIssue } from "@aom-js/api";
 *
 * \@ComponentSchema({ description: "How many seats to release" })
 * class ReleaseIssue extends ErrorIssue {
 *   \@PropertySchema.Number({ description: "Seats to release" })
 *   release!: number;
 * }
 *
 * \@ComponentSchema({ description: "Seats must be released" })
 * class ReleaseConflict extends ConflictResponse {
 *   \@PropertySchema.Type({ value: () => ReleaseIssue, isArray: true, description: "Remarks" })
 *   declare data: ReleaseIssue[];
 * }
 * ```
 */
@ComponentSchema({ description: messages.API_ERROR_ISSUE })
export class ErrorIssue {
  @PropertySchema.String({ isOptional: true, description: messages.API_ERROR_ISSUE_PROPERTY })
  property?: string;

  @PropertySchema.Any({ isOptional: true, description: messages.API_ERROR_ISSUE_VALUE })
  value?: unknown;

  @PropertySchema.Any({ isOptional: true, description: messages.API_ERROR_ISSUE_CONSTRAINTS })
  constraints?: Record<string, string>;

  @PropertySchema.Type({
    value: () => ErrorIssue,
    isArray: true,
    isOptional: true,
    description: messages.API_ERROR_ISSUE_CHILDREN,
  })
  children?: ErrorIssue[];

  @PropertySchema.String({ isOptional: true, description: messages.API_ERROR_ISSUE_MESSAGE })
  message?: string;

  @PropertySchema.Type({
    value: () => ErrorRef,
    isArray: true,
    isOptional: true,
    description: messages.API_ERROR_ISSUE_REFS,
  })
  refs?: ErrorRef[];
}
