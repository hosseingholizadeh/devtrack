import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { LoginForm } from "@/features/auth/components/login-form";
import { safeRedirect } from "@/features/auth/safe-redirect";
import { getCurrentUser } from "@/features/auth/session";
import Loading from "../loading";

export const metadata: Metadata = { title: "Sign in" };

async function Login({ searchParams }: { searchParams: PageProps<"/login">["searchParams"] }) {
  const [user, { next, registered }] = await Promise.all([getCurrentUser(), searchParams]);
  const redirectTo = safeRedirect(next);
  // A real session check: redirecting on the mere presence of a cookie would loop on an expired one.
  if (user) redirect(redirectTo);

  return (
    <>
      {registered ? (
        <p role="status" className="mb-4 rounded-lg bg-success-soft px-4 py-3 text-sm text-success">
          Account created. You can sign in now.
        </p>
      ) : null}
      <LoginForm redirectTo={redirectTo} />
    </>
  );
}

export default function LoginPage(props: PageProps<"/login">) {
  return (
    <>
      <h1 className="mb-4 text-xl font-semibold tracking-tight">Sign in</h1>
      <Suspense fallback={<Loading />}>
        <Login searchParams={props.searchParams} />
      </Suspense>
    </>
  );
}
