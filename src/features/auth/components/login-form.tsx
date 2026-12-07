"use client";

import { useState, type FormEvent } from "react";
import { z } from "zod";
import { buttonClass } from "@/components/ui/button";
import { authClient } from "../client";
import { loginSchema } from "../validation";
import { AuthAlert, AuthField } from "./auth-field";

type Errors = { form?: string; email?: string[]; password?: string[] };

const FAILED = "Could not sign in. Please try again.";

function errorMessage(status: number) {
  if (status === 429) return "Too many attempts. Wait a minute and try again.";
  // One message for a wrong password and an unknown email, so accounts cannot be discovered.
  if (status === 401 || status === 403) return "Incorrect email or password.";
  return FAILED;
}

export function LoginForm({ redirectTo }: { redirectTo: string }) {
  const [errors, setErrors] = useState<Errors>({});
  const [pending, setPending] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = loginSchema.safeParse(Object.fromEntries(new FormData(event.currentTarget)));
    if (!parsed.success) return setErrors(z.flattenError(parsed.error).fieldErrors);

    setErrors({});
    setPending(true);
    try {
      const { error } = await authClient.signIn.email(parsed.data);
      if (!error) {
        // A full page load, so nothing cached for a previous visitor survives.
        window.location.assign(redirectTo);
        return;
      }
      setErrors({ form: errorMessage(error.status) });
    } catch {
      setErrors({ form: FAILED });
    }
    setPending(false);
  }

  return (
    // method="post": a submit before the page is interactive must not put the password in the URL.
    <form method="post" onSubmit={submit} noValidate className="space-y-4">
      <AuthAlert message={errors.form} />
      <AuthField name="email" label="Email" type="email" autoComplete="email" error={errors.email?.[0]} />
      <AuthField
        name="password"
        label="Password"
        type="password"
        autoComplete="current-password"
        error={errors.password?.[0]}
      />
      <button type="submit" disabled={pending} className={`${buttonClass("primary", "lg")} w-full`}>
        {pending ? "Signing in…" : "Sign in"}
      </button>
    </form>
  );
}
