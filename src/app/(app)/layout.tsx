import { Suspense, type ReactNode } from "react";
import { Sidebar } from "@/components/app-shell/sidebar";
import { AccountSection } from "@/features/auth/components/account-section";
import { SessionKeepAlive } from "@/features/auth/components/session-keep-alive";

// The signed-in app shell. Layouts do not re-run on every navigation, so access control is NOT done here: each query
// and Server Action checks the session itself.
export default function AppLayout({ children }: { children: ReactNode }) {
  const account = (
    <Suspense fallback={<div aria-hidden="true" className="h-24 animate-pulse rounded-lg bg-subtle" />}>
      <AccountSection />
    </Suspense>
  );

  return (
    <>
      <SessionKeepAlive />
      {/* The sidebar reads the pathname (a runtime value), so it renders behind Suspense. */}
      <Suspense fallback={<div className="hidden w-60 shrink-0 border-r border-line bg-surface md:block" />}>
        <Sidebar account={account} />
      </Suspense>
      <main className="min-w-0 flex-1">
        <div className="mx-auto w-full max-w-5xl px-4 py-6 md:px-10 md:py-10">{children}</div>
      </main>
    </>
  );
}
