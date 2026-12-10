import { z } from 'zod';

export const startGoogleSchema = {
  query: z.object({ returnTo: z.string().max(512).optional() }),
};

export const googleCallbackSchema = {
  query: z.union([
    z.object({ code: z.string().min(1).max(2048), state: z.string().min(1).max(256) }),
    // The user pressed "Cancel" on Google's screen.
    z.object({ error: z.string().max(128), state: z.string().max(256).optional() }),
  ]),
};

export const emailSignInSchema = {
  body: z.object({
    email: z
      .email()
      .max(254)
      .transform((e) => e.trim().toLowerCase()),
    returnTo: z.string().max(512).optional(),
  }),
};

export const emailSignInCompleteSchema = {
  body: z.object({ token: z.string().min(20).max(128) }),
};
