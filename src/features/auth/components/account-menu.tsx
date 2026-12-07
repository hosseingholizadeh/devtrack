"use client";

import { useState } from "react";
import { buttonClass } from "@/components/ui/button";
import { authClient } from "../client";

/** Who is signed in, and the way out. Shown at the bottom of the sidebar. */
export function AccountMenu({ name, email }: { name: string; email: string }) {
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);

  async function signOut() {
    setPending(true);
    setFailed(false);
    try {
      const { error } = await authClient.signOut();
      if (!error) {
        // A full page load drops the client router cache, so no project data stays in the browser.
        // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- a full load is intended
        window.location.assign("/login");
        return;
      }
    } catch {
      // handled below
    }
    setFailed(true);
    setPending(false);
  }

  return (
    <div className="border-t border-line pt-4">
      <div className="mb-2 min-w-0 px-2.5">
        <p className="truncate text-sm font-medium">{name}</p>
        <p className="truncate text-xs text-muted">{email}</p>
      </div>
      <button type="button" onClick={signOut} disabled={pending} className={`${buttonClass("secondary")} w-full`}>
        {pending ? "Signing out…" : "Sign out"}
      </button>
      {failed ? (
        <p role="alert" className="mt-2 px-2.5 text-xs text-danger">
          Could not sign out. Please try again.
        </p>
      ) : null}
    </div>
  );
}
