import {
  AuthenticationError,
  AuthorizationError,
  type LioranDBClient,
  type Principal,
} from "@liorandb/driver";
import { isLocalModeActive } from "./connection";

/**
 * Passwordless local development has database access but no authenticated
 * principal. Studio still needs a principal-shaped value for its session and
 * capability plumbing, so keep this identity deliberately unprivileged.
 */
export const LOCAL_ANONYMOUS_PRINCIPAL: Principal = {
  user_id: "local-anonymous",
  username: "local",
  credential_version: 0,
  permissions_version: 0,
  must_change_password: false,
  roles: [],
};

function canUseLocalAnonymousPrincipal(client: LioranDBClient): boolean {
  const options = client.options;
  return Boolean(
    isLocalModeActive() &&
      options.isLoopbackHost &&
      !options.username &&
      !options.password,
  );
}

/**
 * Return the authenticated principal, or the local development identity for
 * a passwordless loopback connection whose server permits anonymous access.
 */
export async function getStudioPrincipal(client: LioranDBClient): Promise<Principal> {
  try {
    return await client.me();
  } catch (error) {
    if (
      canUseLocalAnonymousPrincipal(client) &&
      (error instanceof AuthenticationError || error instanceof AuthorizationError)
    ) {
      return LOCAL_ANONYMOUS_PRINCIPAL;
    }
    throw error;
  }
}
