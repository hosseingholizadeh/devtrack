import type { Metadata } from "next";
import { Suspense } from "react";
import { PageHeader } from "@/components/page-header";
import { requireUser } from "@/features/auth/session";
import { createProjectAction } from "@/features/projects/actions";
import { ProjectForm } from "@/features/projects/components/project-form";

export const metadata: Metadata = { title: "New project" };

// Shows no data, but signed-out visitors should land on the login page rather than on a form that cannot be saved.
async function NewProject() {
  await requireUser();
  return (
    <div className="max-w-2xl overflow-hidden rounded-2xl border border-line bg-surface shadow-sm">
      <ProjectForm action={createProjectAction} submitLabel="Create project" cancelHref="/projects" />
    </div>
  );
}

// Direct-URL version of the "New project" panel on /projects.
export default function NewProjectPage() {
  return (
    <>
      <PageHeader title="New project" description="Give it a name; everything else is optional." />
      <Suspense
        fallback={<div role="status" aria-label="Loading" className="h-80 max-w-2xl animate-pulse rounded-2xl bg-subtle" />}
      >
        <NewProject />
      </Suspense>
    </>
  );
}
