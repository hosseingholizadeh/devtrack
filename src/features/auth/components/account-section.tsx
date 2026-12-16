import { unstable_rethrow } from "next/navigation";
import { logError } from "@/lib/log";
import { getCurrentUser } from "../session";
import { AccountMenu } from "./account-menu";

/** Display only: protects nothing. If the session cannot be read, the page's own error handling reports it. */
export async function AccountSection() {
  let user;
  try {
    user = await getCurrentUser();
  } catch (error) {
    unstable_rethrow(error); // let Next.js's own control-flow errors through
    logError("Could not load the account", error);
    return null;
  }
  return user ? <AccountMenu name={user.name} email={user.email} /> : null;
}
