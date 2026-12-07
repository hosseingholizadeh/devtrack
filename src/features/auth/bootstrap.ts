// Creating accounts while registration is closed, and giving pre-authentication projects an owner.
// Used only by scripts/bootstrap-owner.mjs. Nothing in the app imports this, so no request can reach it.
import { randomBytes } from "node:crypto";
import { asc, eq, isNull } from "drizzle-orm";
import { projects } from "@/features/projects/schema";
import type { Database } from "@/lib/db/client";
import { createAuth } from "./auth";
import { users } from "./schema";
import { registerSchema } from "./validation";

export function listUnownedProjects(db: Database) {
  return db
    .select({ id: projects.id, name: projects.name, createdAt: projects.createdAt })
    .from(projects)
    .where(isNull(projects.ownerId))
    .orderBy(asc(projects.createdAt), asc(projects.id));
}

export async function findAccount(db: Database, email: string) {
  const [user] = await db
    .select({ id: users.id, email: users.email, emailVerified: users.emailVerified })
    .from(users)
    .where(eq(users.email, email.trim().toLowerCase()));
  return user;
}

/** Sets `owner_id` and nothing else (not even `updated_at`). Returns how many projects were assigned. */
async function claimUnowned(db: Database, ownerId: string) {
  const claimed = await db
    .update(projects)
    .set({ ownerId })
    .where(isNull(projects.ownerId))
    .returning({ id: projects.id });
  return claimed.length;
}

/**
 * Creates an account through Better Auth (which hashes the password) and, if asked, assigns every unowned project to
 * it. One transaction: on any failure nothing changes. Refuses an existing email, so a project can never be handed to
 * an account that someone else registered first.
 */
export async function createAccount(
  db: Database,
  input: { name: string; email: string; password: string },
  { claim }: { claim: boolean },
) {
  const account = registerSchema.parse(input);
  return db.transaction(async (tx) => {
    // Checked here because sign-up reports success for an existing address (it hides which accounts exist).
    if (await findAccount(tx, account.email)) throw new Error("An account with this email already exists.");

    // A private instance with sign-up open. It serves no requests and creates no session, so its secret is unused.
    const auth = createAuth(tx, {
      secret: randomBytes(32).toString("hex"),
      baseURL: "http://localhost",
      trustedOrigins: [],
      signUpEnabled: true,
    });
    await auth.api.signUpEmail({ body: account });

    const user = await findAccount(tx, account.email);
    if (!user) throw new Error("The account was not created.");
    // The operator vouches for the address: there is no email delivery to verify it with.
    await tx.update(users).set({ emailVerified: true }).where(eq(users.id, user.id));

    return { userId: user.id, claimed: claim ? await claimUnowned(tx, user.id) : 0 };
  });
}

/**
 * Assigns unowned projects to an account that already exists. Only verified accounts qualify: public sign-up cannot
 * produce one while there is no email delivery.
 */
export async function claimForAccount(db: Database, email: string) {
  return db.transaction(async (tx) => {
    const user = await findAccount(tx, email);
    if (!user?.emailVerified) throw new Error("No verified account has this email.");
    return { userId: user.id, claimed: await claimUnowned(tx, user.id) };
  });
}
