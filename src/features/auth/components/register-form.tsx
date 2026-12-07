"use client";

import { useState, type FormEvent } from "react";
import { z } from "zod";
import { buttonClass } from "@/components/ui/button";
import { authClient } from "../client";
import { PASSWORD_MAX, PASSWORD_MIN, registerSchema, USER_NAME_MAX } from "../validation";
import { AuthAlert, AuthField } from "./auth-field";

type Errors = { form?: string; name?: string[]; email?: string[]; password?: string[] };

const FAILED = "Could not create the account. Please try again.";

export function RegisterForm() {
  const [errors, setErrors] = useState<Errors>({});
  const [pending, setPending] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const parsed = registerSchema.safeParse(Object.fromEntries(new FormData(event.currentTarget)));
    if (!parsed.success) return setErrors(z.flattenError(parsed.error).fieldErrors);

    setErrors({});
    setPending(true);
    try {
      const { error } = await authClient.signUp.email(parsed.data);
      if (!error) {
        // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- a full load is intended
        window.location.assign("/login?registered=1");
        return;
      }
      setErrors({ form: error.status === 429 ? "Too many attempts. Wait a minute and try again." : FAILED });
    } catch {
      setErrors({ form: FAILED });
    }
    setPending(false);
  }

  return (
    <form method="post" onSubmit={submit} noValidate className="space-y-4">
      <AuthAlert message={errors.form} />
      <AuthField name="name" label="Name" autoComplete="name" maxLength={USER_NAME_MAX} error={errors.name?.[0]} />
      <AuthField name="email" label="Email" type="email" autoComplete="email" error={errors.email?.[0]} />
      <AuthField
        name="password"
        label={`Password (at least ${PASSWORD_MIN} characters)`}
        type="password"
        autoComplete="new-password"
        maxLength={PASSWORD_MAX}
        error={errors.password?.[0]}
      />
      <button type="submit" disabled={pending} className={`${buttonClass("primary", "lg")} w-full`}>
        {pending ? "Creating account…" : "Create account"}
      </button>
    </form>
  );
}
