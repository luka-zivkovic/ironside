import { z } from "zod";
import { isoDateTime } from "./iso-datetime.js";

export const ownerUsernameSchema = z
  .string()
  .trim()
  .min(3)
  .max(64)
  .regex(/^[A-Za-z0-9._-]+$/, "use letters, numbers, dots, underscores, or hyphens");

// Cap by characters at the wire boundary as well as bytes in the password
// helper. This prevents accidentally feeding unbounded attacker input into
// the deliberately expensive password KDF.
//
// Characters are UTF-16 code units, as zod 4.4's `.min()` and `.max()`
// counted them. zod 4.6 counts code points, which would refuse at login an
// existing password of 6 to 11 emoji. The issues match the old ones.
const MIN_PASSWORD_LENGTH = 12;
const MAX_PASSWORD_LENGTH = 256;
export const ownerPasswordSchema = z.string().check((ctx) => {
  const length = ctx.value.length;
  if (length < MIN_PASSWORD_LENGTH) {
    ctx.issues.push({ origin: "string", code: "too_small", minimum: MIN_PASSWORD_LENGTH, inclusive: true, input: ctx.value });
  } else if (length > MAX_PASSWORD_LENGTH) {
    ctx.issues.push({ origin: "string", code: "too_big", maximum: MAX_PASSWORD_LENGTH, inclusive: true, input: ctx.value });
  }
});

export const setupTokenSchema = z.string().regex(/^ironside_setup_[A-Za-z0-9_-]{43}$/);
export const recoveryTokenSchema = z.string().regex(/^ironside_recovery_[A-Za-z0-9_-]{43}$/);

export const ownerSetupRequestSchema = z.object({
  token: setupTokenSchema,
  username: ownerUsernameSchema,
  password: ownerPasswordSchema
});
export type OwnerSetupRequest = z.infer<typeof ownerSetupRequestSchema>;

export const ownerLoginRequestSchema = z.object({
  username: ownerUsernameSchema,
  password: ownerPasswordSchema
});
export type OwnerLoginRequest = z.infer<typeof ownerLoginRequestSchema>;

export const ownerRecoveryRequestSchema = z.object({
  token: recoveryTokenSchema,
  password: ownerPasswordSchema
});
export type OwnerRecoveryRequest = z.infer<typeof ownerRecoveryRequestSchema>;

export const ownerSessionSchema = z.object({
  principalId: z.string(),
  organizationId: z.string(),
  organizationName: z.string(),
  username: z.string(),
  createdAt: isoDateTime({ offset: true }),
  idleExpiresAt: isoDateTime({ offset: true }),
  absoluteExpiresAt: isoDateTime({ offset: true })
});
export type OwnerSessionResponse = z.infer<typeof ownerSessionSchema>;

export const ownerAuthStatusSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("setup") }),
  z.object({ state: z.literal("login"), organizationName: z.string(), username: z.string() })
]);
export type OwnerAuthStatus = z.infer<typeof ownerAuthStatusSchema>;
