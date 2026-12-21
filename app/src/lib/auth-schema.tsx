import z from "zod";

export const emailSignInSchema = z.object({
  email: z.email(),
  password: z.string().min(8),
  callbackURL: z
    .string()
    .refine(
      (value) => value.startsWith("/") && !value.startsWith("//"),
      "Callback URL must be a same-origin path",
    )
    .optional(),
  rememberMe: z.boolean().optional(),
});

export const emailSignUpSchema = z.object({
  email: z.email(),
});

export const initialAdminSignUpSchema = z.object({
  name: z.string().trim().min(1).max(128),
  email: z.email(),
  password: z.string().min(8).max(128),
});
