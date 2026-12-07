# Authentication

Email and password sign-in with [Better Auth](https://better-auth.com), sessions stored in PostgreSQL.
Every project belongs to one user, and users can only reach their own.

## How access is enforced

| Layer | What it does |
|---|---|
| `src/proxy.ts` | Redirects page loads without a session cookie to `/login`. Convenience only. |
| `requireUser()` | Validates the session in the database. Every query and Server Action calls it. |
| `projects/repository.ts` | Every function filters by `ownerId`, taken only from the session. |

New code that touches projects must go through the repository with the id from `requireUser()`.
Another user's project behaves exactly like a missing one.

## Settings

See `.env.example`. `BETTER_AUTH_SECRET` is required. Registration stays closed unless
`AUTH_SIGNUP_ENABLED` is `true`.

Email verification and password reset are not available yet: they need a domain and an email provider.
Do not open registration before then. The hooks for them are noted in `src/features/auth/auth.ts`.

## Creating an account

While registration is closed, accounts are created from a terminal. The script lists projects that have
no owner (those created before authentication) and asks before assigning them.

PowerShell:

```powershell
$env:DATABASE_URL = Read-Host "Connection string"   # keeps it out of the command history
npm run auth:bootstrap
Remove-Item Env:DATABASE_URL
```

It reads no environment files, prints the target database first, and changes nothing until you confirm.
The password is typed at a hidden prompt.

## Releasing

### Release A (this one)

For each environment, in order. Production steps need explicit approval.

1. Set `BETTER_AUTH_SECRET` for the environment in Vercel. Leave `AUTH_SIGNUP_ENABLED` unset.
2. Apply migrations to that environment's database: set `DATABASE_URL` as above, then
   `npm run db:migrate`.
3. Deploy.
4. Run `npm run auth:bootstrap` against the same database.
5. Work through the browser checklist below.

After releasing, do not roll back to a build from before authentication: it shows data to anyone.

### Release B (later, a separate change)

Makes `projects.owner_id` required. It must not ship together with Release A, because pending migrations
are applied together and existing unowned rows would make them all fail.

Before releasing it, this must return 0 in every environment:

```sql
select count(*) from projects where owner_id is null;
```

## Browser checklist

Use two accounts, A and B (create both with the bootstrap script), and a private window for B.

Signed out

- [ ] `/projects`, `/projects/new` and a project URL all lead to `/login`.
- [ ] `/register` says registration is closed.

Signing in

- [ ] A wrong password and an unknown email show the same message.
- [ ] Several wrong attempts in a row show "Too many attempts".
- [ ] After signing in from a redirected project URL, you land on that page.
- [ ] While signed in, `/login` and `/register` lead to the projects page.

Ownership

- [ ] A creates, edits and deletes a project.
- [ ] B's list does not show A's projects.
- [ ] B opening A's project URL, and its `/edit` URL, sees "Project not found".

Signing out

- [ ] The sidebar shows the right name and email, on desktop and in the mobile menu.
- [ ] After "Sign out", the browser's Back button shows no project data after a reload.
- [ ] With two tabs open, signing out in one means the next action in the other leads to `/login`.

Terminal

- [ ] The bootstrap script shows nothing while you type the password.
