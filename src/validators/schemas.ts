import { z } from 'zod';
import { ValidationError, type ValidationIssue } from '../utils/errors';
import {
  BULK_MAX_CONCURRENCY,
  BULK_MAX_NUMBERS_PER_BATCH,
} from '../types/bulk';
import { OUTPUT_FORMATS } from '../types/caller';
import { SCOPES } from '../types/auth';
import { isIsoTimestamp } from '../providers/schema';

export const outputFormatSchema = z.enum(OUTPUT_FORMATS);

export const formatQuerySchema = z
  .object({
    format: outputFormatSchema.optional(),
  })
  .strict();

export const searchInputSchema = z
  .object({
    number: z.string().trim().min(1, 'number is required.').max(64, 'number is too long.'),
    defaultCountry: z
      .string()
      .trim()
      .regex(/^[A-Za-z]{2}$/, 'defaultCountry must be a two-letter ISO country code.')
      .transform((value) => value.toUpperCase())
      .optional(),
  })
  .strict();

export const bulkSearchInputSchema = (maxNumbers: number) =>
  z
    .object({
      numbers: z
        .array(z.string().trim().min(1, 'Phone number entries cannot be blank.').max(64))
        .min(1, 'numbers must contain at least one phone number.')
        .max(maxNumbers, `numbers cannot contain more than ${maxNumbers} entries.`),
      batchSize: z
        .number()
        .int('batchSize must be an integer.')
        .min(1, 'batchSize must be at least 1.')
        .max(BULK_MAX_NUMBERS_PER_BATCH, `batchSize cannot exceed ${BULK_MAX_NUMBERS_PER_BATCH}.`)
        .optional(),
      concurrency: z
        .number()
        .int('concurrency must be an integer.')
        .min(1, 'concurrency must be at least 1.')
        .max(BULK_MAX_CONCURRENCY, `concurrency cannot exceed ${BULK_MAX_CONCURRENCY}.`)
        .optional(),
    })
    .strict();

export const loginRequestSchema = z
  .object({
    identifier: z.string().trim().min(3, 'identifier is required.').max(254, 'identifier is too long.'),
  })
  .strict();

export const verifyOtpRequestSchema = z
  .object({
    identifier: z.string().trim().min(3, 'identifier is required.').max(254, 'identifier is too long.'),
    challengeId: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9._:~-]{1,256}$/, 'challengeId is invalid.'),
    code: z
      .string()
      .trim()
      .regex(/^\d{4,10}$/, 'Verification code must contain 4 to 10 digits.'),
  })
  .strict();

export const historyQuerySchema = z
  .object({
    limit: z.coerce
      .number()
      .int('limit must be an integer.')
      .min(1, 'limit must be at least 1.')
      .max(100, 'limit cannot exceed 100.')
      .default(20),
    offset: z.coerce
      .number()
      .int('offset must be an integer.')
      .min(0, 'offset cannot be negative.')
      .max(100_000, 'offset is too large.')
      .default(0),
    format: outputFormatSchema.optional(),
  })
  .strict();

export const apiKeyIdSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{1,64}$/, 'id must match [A-Za-z0-9_-]{1,64}.');

export const apiKeyCreateRequestSchema = z
  .object({
    id: apiKeyIdSchema.optional(),
    name: z.string().trim().min(1, 'name cannot be blank.').max(100, 'name is too long.').optional(),
    scopes: z.array(z.enum(SCOPES)).min(1, 'scopes must contain at least one scope.').optional(),
    expiresAt: z
      .string()
      .trim()
      .refine(isIsoTimestamp, 'expiresAt must be an ISO-8601 timestamp with a timezone.')
      .optional(),
  })
  .strict();

export const apiKeyParamsSchema = z
  .object({
    id: apiKeyIdSchema,
  })
  .strict();

// ---- SaaS account, subscription, and billing request schemas ----

const emailField = z.string().trim().min(3, 'email is required.').max(254, 'email is too long.');
const passwordField = z
  .string()
  .min(1, 'password is required.')
  .max(512, 'password is too long.');
const opaqueTokenField = z.string().trim().min(1, 'token is required.').max(256, 'token is too long.');

export const accountRegisterSchema = z
  .object({
    email: emailField,
    password: passwordField,
  })
  .strict();

export const verifyEmailSchema = z.object({ token: opaqueTokenField }).strict();

export const resendVerificationSchema = z.object({ email: emailField }).strict();

export const passwordLoginSchema = z
  .object({
    email: emailField,
    password: passwordField,
  })
  .strict();

export const passwordForgotSchema = z.object({ email: emailField }).strict();

export const passwordResetSchema = z
  .object({
    token: opaqueTokenField,
    password: passwordField,
  })
  .strict();

export const accountDeleteSchema = z
  .object({
    confirm: z.literal('DELETE', {
      message: 'Send {"confirm":"DELETE"} to permanently delete the account.',
    }),
  })
  .strict();

export const accountApiKeyCreateSchema = z
  .object({
    name: z.string().trim().min(1, 'name cannot be blank.').max(100, 'name is too long.'),
    scopes: z
      .array(z.enum(['search', 'bulk', 'history']))
      .min(1, 'scopes must contain at least one scope.')
      .optional(),
    expiresAt: z
      .string()
      .trim()
      .refine(isIsoTimestamp, 'expiresAt must be an ISO-8601 timestamp with a timezone.')
      .optional(),
  })
  .strict();

export const sessionParamsSchema = z
  .object({
    id: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_-]{8,64}$/, 'session id is invalid.'),
  })
  .strict();

export const billingCheckoutSchema = z
  .object({
    planId: z.enum(['starter', 'professional', 'enterprise']),
  })
  .strict();

export const billingCancelSchema = z
  .object({
    atPeriodEnd: z.boolean().optional(),
  })
  .strict();

export const billingPlanChangeSchema = z
  .object({
    planId: z.enum(['starter', 'professional', 'enterprise']),
  })
  .strict();

export const billingInvoicesQuerySchema = z
  .object({
    limit: z.coerce
      .number()
      .int('limit must be an integer.')
      .min(1, 'limit must be at least 1.')
      .max(100, 'limit cannot exceed 100.')
      .default(10),
    format: outputFormatSchema.optional(),
  })
  .strict();

// ---- Phase 5: MFA and self-service account analytics ----

export const passwordMfaVerifySchema = z
  .object({
    challengeToken: opaqueTokenField,
    code: z.string().trim().min(1, 'code is required.').max(64, 'code is too long.'),
  })
  .strict();

export const mfaEnableSchema = z
  .object({
    code: z
      .string()
      .trim()
      .regex(/^\d{6}$/, 'code must contain exactly 6 digits.'),
  })
  .strict();

export const mfaDisableSchema = z
  .object({
    password: passwordField,
    code: z.string().trim().min(1, 'code is required.').max(64, 'code is too long.'),
  })
  .strict();

const pageLimitField = z.coerce
  .number()
  .int('limit must be an integer.')
  .min(1, 'limit must be at least 1.')
  .max(100, 'limit cannot exceed 100.')
  .default(20);
const pageOffsetField = z.coerce
  .number()
  .int('offset must be an integer.')
  .min(0, 'offset cannot be negative.')
  .max(100_000, 'offset is too large.')
  .default(0);

export const accountUsageHistoryQuerySchema = z
  .object({
    days: z.coerce
      .number()
      .int('days must be an integer.')
      .min(1, 'days must be at least 1.')
      .max(365, 'days cannot exceed 365.')
      .default(30),
    format: outputFormatSchema.optional(),
  })
  .strict();

export const accountUsageExportQuerySchema = z
  .object({
    days: z.coerce
      .number()
      .int('days must be an integer.')
      .min(1, 'days must be at least 1.')
      .max(365, 'days cannot exceed 365.')
      .default(30),
    format: z.enum(['csv', 'json']).default('csv'),
  })
  .strict();

export const accountRequestHistoryQuerySchema = z
  .object({
    limit: pageLimitField,
    offset: pageOffsetField,
    status: z.enum(['found', 'not_found', 'error']).optional(),
    format: outputFormatSchema.optional(),
  })
  .strict();

export const accountEventQuerySchema = z
  .object({
    limit: pageLimitField,
    offset: pageOffsetField,
    format: outputFormatSchema.optional(),
  })
  .strict();

export function validationIssuesFromZod(error: z.ZodError): ValidationIssue[] {
  return error.issues.map((issue) => ({
    path: issue.path.length > 0 ? issue.path.join('.') : '(root)',
    message: issue.message,
  }));
}

/**
 * Validates unknown input with a Zod schema and converts failures into the
 * application's ValidationError shape. Validation details contain field paths
 * and messages only, never submitted values.
 */
export function parseInput<TSchema extends z.ZodType>(
  schema: TSchema,
  data: unknown,
  message = 'The request could not be validated.',
): z.output<TSchema> {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new ValidationError(message, validationIssuesFromZod(result.error));
  }
  return result.data;
}
