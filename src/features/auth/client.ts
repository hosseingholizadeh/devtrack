"use client";

import { createAuthClient } from "better-auth/react";

// Same origin as the page, so no base URL is needed. Auth forms use this client rather than Server Actions because
// server-side `auth.api` calls skip Better Auth's rate limits and origin checks.
export const authClient = createAuthClient();
