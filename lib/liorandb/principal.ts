import {
  AuthenticationError,
  AuthorizationError,
  type LioranDBClient,
  type PermissionGrant,
  type Principal,
  type RoleRecord,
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

export interface StudioPrincipalPermissions {
  readonly roleIdentifiers: readonly string[];
  readonly grants: readonly PermissionGrant[];
  readonly verified: boolean;
}

/**
 * Resolve permissions from server-issued principal/role metadata. A username
 * is intentionally never used as an authorization signal.
 */
export async function getStudioPrincipalPermissions(
  client: LioranDBClient,
  principal: Principal,
): Promise<StudioPrincipalPermissions> {
  const roleIdentifiers = [...principal.roles];
  const principalWithPermissions = principal as Principal & {
    readonly grants?: readonly PermissionGrant[];
    readonly permissions?: readonly PermissionGrant[];
    readonly effective_permissions?: readonly PermissionGrant[];
  };
  const advertisedGrants =
    principalWithPermissions.grants ??
    principalWithPermissions.permissions ??
    principalWithPermissions.effective_permissions;

  if (Array.isArray(advertisedGrants)) {
    return {
      roleIdentifiers,
      grants: advertisedGrants,
      verified: true,
    };
  }

  try {
    const roles = await client.roles.listRoles();
    const principalRoles = new Set(roleIdentifiers);
    const grants = roles
      .filter((role: RoleRecord) => principalRoles.has(role.name) || principalRoles.has(role.id))
      .flatMap((role) => role.grants);
    return { roleIdentifiers, grants, verified: true };
  } catch {
    return { roleIdentifiers, grants: [], verified: false };
  }
}
