"use client";

import { useEffect } from "react";
import { buttonClass } from "@/components/ui/button";

export default function AuthError({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <div role="alert" className="text-center">
      <h1 className="text-lg font-semibold">Something went wrong</h1>
      <p className="mt-1 text-sm text-muted">We couldn&apos;t reach the sign-in service. Please try again.</p>
      <button type="button" onClick={() => retry()} className={`${buttonClass("primary", "lg")} mt-6`}>
        Try again
      </button>
    </div>
  );
}
