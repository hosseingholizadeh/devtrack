import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { RegisterForm } from "@/features/auth/components/register-form";
import { readAuthConfig } from "@/features/auth/config";
import { getCurrentUser } from "@/features/auth/session";
import Loading from "../loading";

export const metadata: Metadata = { title: "Create account" };

async function Register() {
  if (await getCurrentUser()) redirect("/projects");

  // Only decides what to show. The sign-up endpoint enforces the same setting.
  return readAuthConfig().signUpEnabled ? (
    <RegisterForm />
  ) : (
    <p className="text-sm text-muted">Registration is currently closed.</p>
  );
}

export default function RegisterPage() {
  return (
    <>
      <h1 className="mb-4 text-xl font-semibold tracking-tight">Create account</h1>
      <Suspense fallback={<Loading />}>
        <Register />
      </Suspense>
      <p className="mt-4 text-center text-sm text-muted">
        Already have an account?{" "}
        <Link href="/login" className="rounded font-medium text-accent hover:underline">
          Sign in
        </Link>
      </p>
    </>
  );
}
