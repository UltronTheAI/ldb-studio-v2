import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  AuthorizationError,
  LioranDBClient,
  NotFoundError,
} from "@liorandb/driver";

import { resolveDatabaseContext } from "../lib/liorandb/discovery";

function fakeClient(overrides: Record<string, unknown>): LioranDBClient {
  return {
    me: async () => ({
      user_id: "user-1",
      username: "admin",
      credential_version: 1,
      permissions_version: 1,
      must_change_password: false,
      roles: [],
      grants: [],
    }),
    getMyAllocation: async () => {
      throw new AuthorizationError("allocation unavailable");
    },
    ...overrides,
  } as unknown as LioranDBClient;
}

describe("database discovery compatibility", () => {
  it("treats an unsupported ListMyDatabases endpoint as unavailable discovery", async () => {
    const client = fakeClient({
      listMyDatabases: async () => {
        throw new NotFoundError(
          "ListMyDatabases could not find the requested LioranDB resource.",
          { operation: "ListMyDatabases", grpcStatusCode: 5, grpcStatusName: "NOT_FOUND" },
        );
      },
    });

    const previous = process.env.STUDIO_DATABASE_DISCOVERY_DIAGNOSTICS;
    process.env.STUDIO_DATABASE_DISCOVERY_DIAGNOSTICS = "0";
    try {
      const resolution = await resolveDatabaseContext(client);
      assert.deepEqual(resolution.databases, []);
      assert.equal(resolution.databaseDiscoveryVerified, false);
      assert.equal(resolution.databaseScope, "unselected");
    } finally {
      if (previous === undefined) delete process.env.STUDIO_DATABASE_DISCOVERY_DIAGNOSTICS;
      else process.env.STUDIO_DATABASE_DISCOVERY_DIAGNOSTICS = previous;
    }
  });

  it("opens an explicitly authorized database without listing databases", async () => {
    let listed = false;
    let opened = "";
    const client = fakeClient({
      listMyDatabases: async () => {
        listed = true;
        return [];
      },
      db: (name: string) => ({
        listCollections: async () => {
          opened = name;
          return [];
        },
      }),
    });

    const resolution = await resolveDatabaseContext(client, "tenant-db");
    assert.equal(opened, "tenant-db");
    assert.equal(listed, false);
    assert.deepEqual(resolution.databases, ["tenant-db"]);
    assert.equal(resolution.scopedDatabase, "tenant-db");
    assert.equal(resolution.databaseScope, "explicit");
  });

  it("does not turn an unauthorized explicit database into an authorized one", async () => {
    const client = fakeClient({
      db: () => ({
        listCollections: async () => {
          throw new AuthorizationError("collection access denied");
        },
      }),
    });

    await assert.rejects(
      resolveDatabaseContext(client, "not-authorized"),
      AuthorizationError,
    );
  });
});
