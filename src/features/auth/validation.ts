import { z } from "zod";

export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 128;
export const USER_NAME_MAX = 100;

const email = z.string().trim().pipe(z.email({ error: "Enter a valid email address" }));

export const loginSchema = z.object({
  email,
  // No length rules on sign-in: the stored hash decides.
  password: z.string().min(1, "Password is required"),
});

export const registerSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Name is required")
    .max(USER_NAME_MAX, `Name must be at most ${USER_NAME_MAX} characters`),
  email,
  password: z
    .string()
    .min(PASSWORD_MIN, `Password must be at least ${PASSWORD_MIN} characters`)
    .max(PASSWORD_MAX, `Password must be at most ${PASSWORD_MAX} characters`),
});
