import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ConfigurationError,
  ConnectionError,
  LioranDBClient,
} from "@liorandb/driver";

import {
  isLoopbackHost,
  isCloudMetadataHost,
  isPrivateNetworkHost,
  classifyConnectionTarget,
  getSanitizedConnectionMetadata,
  validateConnectionTarget,
  sanitizeConnectionString,
  parseAndClassifyConnection,
  normalizeConnectionUri,
  isLocalAllowedByEnv,
  isLocalModeActive,
} from "../lib/liorandb/connection";
import { sanitizeSavedConnectionUri } from "../lib/studio/connection-profile";

import {
  LocalTargetNotReachableError,
  ProhibitedTargetError,
  mapStudioError,
  redactMessage,
} from "../lib/liorandb/errors";
import { normalizeConnectionUriSyntax } from "../lib/studio/url-utils";

describe("LioranDB Studio Connection Architecture & Target Classification", () => {
  describe("Local environment mode", () => {
    it("allows loopback targets when LOCAL=true", () => {
      const previousLocal = process.env.LOCAL;
      const previousLowercaseLocal = process.env.local;

      try {
        process.env.LOCAL = "true";
        delete process.env.local;

        assert.equal(isLocalModeActive(), true);
        assert.equal(isLocalAllowedByEnv(), true);
        assert.doesNotThrow(() =>
          validateConnectionTarget("liorandb://127.0.0.1:27018/"),
        );
      } finally {
        if (previousLocal === undefined) delete process.env.LOCAL;
        else process.env.LOCAL = previousLocal;
        if (previousLowercaseLocal === undefined) delete process.env.local;
        else process.env.local = previousLowercaseLocal;
      }
    });
  });

  describe("Target Classification", () => {
    it("classifies 127.0.0.1 as local-loopback", () => {
      assert.equal(isLoopbackHost("127.0.0.1"), true);
      assert.equal(classifyConnectionTarget("127.0.0.1"), "local-loopback");
    });

    it("classifies localhost and variations as local-loopback", () => {
      assert.equal(isLoopbackHost("localhost"), true);
      assert.equal(isLoopbackHost("localhost."), true);
      assert.equal(isLoopbackHost("app.localhost"), true);
      assert.equal(classifyConnectionTarget("localhost"), "local-loopback");
    });

    it("classifies ::1 and [::1] as local-loopback", () => {
      assert.equal(isLoopbackHost("::1"), true);
      assert.equal(isLoopbackHost("[::1]"), true);
      assert.equal(isLoopbackHost("0:0:0:0:0:0:0:1"), true);
      assert.equal(classifyConnectionTarget("::1"), "local-loopback");
    });

    it("classifies other 127.x.x.x IPv4 loopbacks as local-loopback", () => {
      assert.equal(isLoopbackHost("127.0.0.2"), true);
      assert.equal(isLoopbackHost("127.255.0.1"), true);
      assert.equal(classifyConnectionTarget("127.0.0.2"), "local-loopback");
    });

    it("classifies remote IPv4 as remote", () => {
      assert.equal(isLoopbackHost("93.184.216.34"), false);
      assert.equal(classifyConnectionTarget("93.184.216.34"), "remote");
    });

    it("classifies remote hostname as remote", () => {
      assert.equal(isLoopbackHost("swaraj.db.liorandb.com"), false);
      assert.equal(classifyConnectionTarget("swaraj.db.liorandb.com"), "remote");
    });

    it("classifies cloud metadata and link-local addresses for SSRF protection", () => {
      assert.equal(isCloudMetadataHost("169.254.169.254"), true);
      assert.equal(isCloudMetadataHost("169.254.1.1"), true);
      assert.equal(isCloudMetadataHost("instance-data"), true);
      assert.equal(isCloudMetadataHost("fd00:ec2::254"), true);
      assert.equal(classifyConnectionTarget("169.254.169.254"), "cloud-metadata");
    });

    it("classifies private network addresses", () => {
      assert.equal(isPrivateNetworkHost("10.0.0.1"), true);
      assert.equal(isPrivateNetworkHost("172.16.0.1"), true);
      assert.equal(isPrivateNetworkHost("192.168.1.100"), true);
      assert.equal(classifyConnectionTarget("192.168.1.100"), "private-network");
    });
  });

  describe("URI Parsing & Metadata Extraction", () => {
    it("normalizes the legacy username@password:host:port layout", () => {
      const legacyUri =
        "liorandb://admin@K7mQ9vR2xT6nP4wY8bH3cF5jL1sD0zAa:127.0.0.1:27018/";
      const normalized = normalizeConnectionUri(legacyUri);
      const { parsed, targetType } = parseAndClassifyConnection(legacyUri);

      assert.equal(
        normalized,
        "liorandb://admin:K7mQ9vR2xT6nP4wY8bH3cF5jL1sD0zAa@127.0.0.1:27018/",
      );
      assert.equal(parsed.username, "admin");
      assert.equal(parsed.password, "K7mQ9vR2xT6nP4wY8bH3cF5jL1sD0zAa");
      assert.equal(parsed.host, "127.0.0.1");
      assert.equal(parsed.port, 27018);
      assert.equal(targetType, "local-loopback");
    });

    it("handles percent-encoded passwords with special characters", () => {
      const uri = "liorandb://admin:N8v%40K3m%21T7q%23X2pL@127.0.0.1:27018/default";
      const { parsed, targetType, isLocal } = parseAndClassifyConnection(uri);

      assert.equal(parsed.host, "127.0.0.1");
      assert.equal(parsed.port, 27018);
      assert.equal(parsed.username, "admin");
      assert.equal(parsed.password, "N8v@K3m!T7q#X2pL");
      assert.equal(parsed.database, "default");
      assert.equal(targetType, "local-loopback");
      assert.equal(isLocal, true);
    });

    it("handles URI with database component", () => {
      const uri = "liorandb://admin:password@swaraj.db.liorandb.com:443/production";
      const metadata = getSanitizedConnectionMetadata(uri);

      assert.equal(metadata.host, "swaraj.db.liorandb.com");
      assert.equal(metadata.port, 443);
      assert.equal(metadata.database, "production");
      assert.equal(metadata.targetType, "remote");
      assert.equal(metadata.isLocal, false);
      assert.equal(metadata.tls, true);
    });

    it("handles URI without database component", () => {
      const uri = "liorandb://admin:password@swaraj.db.liorandb.com:443";
      const metadata = getSanitizedConnectionMetadata(uri);

      assert.equal(metadata.host, "swaraj.db.liorandb.com");
      assert.equal(metadata.port, 443);
      assert.equal(metadata.database, null);
      assert.equal(metadata.targetType, "remote");
      assert.equal(metadata.isLocal, false);
    });

    it("accepts the canonical cloud URI with no database path or query", () => {
      const uri = "liorandb://admin:ExamplePassword123@cx02.db.liorandb.com:443/";
      const { parsed } = parseAndClassifyConnection(uri);
      assert.equal(parsed.username, "admin");
      assert.equal(parsed.password, "ExamplePassword123");
      assert.equal(parsed.host, "cx02.db.liorandb.com");
      assert.equal(parsed.port, 443);
      assert.equal(parsed.database, undefined);
      assert.equal(parsed.tls, true);
      assert.equal(parsed.transport, "grpc");
    });

    it("decodes reserved credentials exactly once", () => {
      const uri = "liorandb://user%40tenant:p%40ss%23word%2521@cx02.db.liorandb.com:443/";
      const { parsed } = parseAndClassifyConnection(uri);
      assert.equal(parsed.username, "user@tenant");
      assert.equal(parsed.password, "p@ss#word%21");
    });

    it("normalizes encoded percent, dollar, caret, and equals characters exactly once", () => {
      const uri = "liorandb://admin:%25%5E%3D%24@cx02.db.liorandb.com:443/";
      const { parsed } = parseAndClassifyConnection(uri);

      assert.equal(parsed.username, "admin");
      assert.equal(parsed.password, "%^=$");
      assert.equal(parsed.host, "cx02.db.liorandb.com");
      assert.equal(parsed.port, 443);
      assert.equal(parsed.database, undefined);
    });

    it("preserves already encoded password text without double encoding", () => {
      const uri = "liorandb://admin:%2525%255E%253D%2524@cx02.db.liorandb.com:443";
      const { parsed } = parseAndClassifyConnection(uri);

      assert.equal(parsed.password, "%25%5E%3D%24");
      assert.equal(parsed.database, undefined);
    });

    it("encodes plain-text special characters before the driver parses them", () => {
      const plainPassword = "p%^=$@#";
      const uri = `liorandb://admin:${plainPassword}@cx02.db.liorandb.com:443/`;
      const normalized = normalizeConnectionUriSyntax(uri);
      const { parsed } = parseAndClassifyConnection(uri);

      assert.equal(normalized, "liorandb://admin:p%25%5E%3D%24%40%23@cx02.db.liorandb.com:443/");
      assert.equal(parsed.password, plainPassword);
    });

    it("preserves mixed plain and encoded password characters", () => {
      const uri = "liorandb://admin:p%40ss%^=%2524@cx02.db.liorandb.com:443/";
      const normalized = normalizeConnectionUriSyntax(uri);
      const { parsed } = parseAndClassifyConnection(uri);

      assert.equal(normalized, "liorandb://admin:p%40ss%25%5E%3D%2524@cx02.db.liorandb.com:443/");
      assert.equal(parsed.password, "p@ss%^=%24");
    });

    it("treats malformed percent sequences as literal percent characters", () => {
      const uri = "liorandb://admin:p%2Gss%password@cx02.db.liorandb.com:443/";
      const normalized = normalizeConnectionUriSyntax(uri);
      const { parsed } = parseAndClassifyConnection(uri);

      assert.equal(normalized, "liorandb://admin:p%252Gss%25password@cx02.db.liorandb.com:443/");
      assert.equal(parsed.password, "p%2Gss%password");
    });

    it("rejects a URI whose authority cannot identify a valid endpoint", () => {
      assert.throws(
        () => normalizeConnectionUriSyntax("liorandb://admin:p#ss@not-an-endpoint/"),
        /ambiguous or malformed credential/,
      );
    });

    it("accepts a valid base URI with no database or query parameters", () => {
      const uri = "liorandb://admin:%25%24%5E%3D@cx02.db.liorandb.com:443/";
      assert.doesNotThrow(() => parseAndClassifyConnection(uri));
      const metadata = getSanitizedConnectionMetadata(uri);
      assert.equal(metadata.database, null);
      assert.equal(metadata.host, "cx02.db.liorandb.com");
      assert.equal(metadata.port, 443);
    });

    it("saves a passwordless profile without losing endpoint or TLS details", () => {
      const uri = "liorandb://admin:%25%24%5E%3D@cx02.db.liorandb.com:443/?transport=grpc";
      const saved = sanitizeSavedConnectionUri(uri);
      const parsed = new URL(saved);

      assert.equal(parsed.username, "admin");
      assert.equal(parsed.password, "");
      assert.equal(parsed.hostname, "cx02.db.liorandb.com");
      assert.equal(parsed.port, "443");
      assert.equal(parsed.searchParams.get("transport"), "grpc");
      assert.ok(!saved.includes("%25%24%5E%3D"));
    });

    it("handles IPv6 URI format", () => {
      const uri = "liorandb://admin:password@[::1]:27018/mydb";
      const metadata = getSanitizedConnectionMetadata(uri);

      assert.equal(metadata.host, "::1");
      assert.equal(metadata.port, 27018);
      assert.equal(metadata.database, "mydb");
      assert.equal(metadata.targetType, "local-loopback");
      assert.equal(metadata.isLocal, true);
    });

    it("throws ConfigurationError on malformed URIs", () => {
      assert.throws(() => {
        getSanitizedConnectionMetadata("not-a-valid-uri");
      });
    });
  });

  describe("Validation & Hosted Security", () => {
    it("blocks localhost when allowLocal is false (hosted environment simulation)", () => {
      const uri = "liorandb://admin:password@127.0.0.1:27018/default";

      assert.throws(
        () => {
          validateConnectionTarget(uri, { allowLocal: false });
        },
        (err: unknown) => {
          assert.ok(err instanceof LocalTargetNotReachableError);
          assert.equal(err.targetHost, "127.0.0.1");
          assert.equal(err.targetPort, 27018);
          assert.match(err.message, /Local database detected/);
          assert.match(err.message, /hosted remotely/);
          return true;
        },
      );
    });

    it("blocks cloud metadata SSRF targets unconditionally", () => {
      const uri = "liorandb://admin:password@169.254.169.254:27018/default";

      assert.throws(
        () => {
          validateConnectionTarget(uri);
        },
        (err: unknown) => {
          assert.ok(err instanceof ProhibitedTargetError);
          assert.match(err.message, /restricted/);
          return true;
        },
      );
    });

    it("allows valid remote targets in hosted mode", () => {
      const uri = "liorandb://admin:password@swaraj.db.liorandb.com:443/default";
      const metadata = validateConnectionTarget(uri, { allowLocal: false });

      assert.equal(metadata.host, "swaraj.db.liorandb.com");
      assert.equal(metadata.targetType, "remote");
    });
  });

  describe("Credential Sanitization & Error Redaction", () => {
    it("sanitizes connection strings by masking passwords", () => {
      const uri = "liorandb://admin:SuperSecret123!@127.0.0.1:27018/default";
      const sanitized = sanitizeConnectionString(uri);

      assert.ok(!sanitized.includes("SuperSecret123!"));
      assert.ok(sanitized.includes("admin:***@127.0.0.1:27018"));
    });

    it("redacts credentials from error messages", () => {
      const raw = "Failed to connect to liorandb://admin:P%40ssw0rd!@127.0.0.1:27018/default";
      const redacted = redactMessage(raw);

      assert.ok(!redacted.includes("P%40ssw0rd!"));
      assert.ok(redacted.includes("admin:***@127.0.0.1:27018"));
    });

    it("maps LocalTargetNotReachableError cleanly to user-friendly descriptor", () => {
      const err = new LocalTargetNotReachableError("127.0.0.1", 27018);
      const mapped = mapStudioError(err);

      assert.equal(mapped.title, "Local database detected");
      assert.match(mapped.message, /hosted remotely/);
      assert.equal(mapped.code, "LDB_LOCAL_TARGET_HOSTED_STUDIO");
    });
  });

  describe("Exclusive gRPC Transport Enforcement & Zero HTTP Fallback", () => {
    it("reports transport: grpc unconditionally in connection metadata", () => {
      const uri = "liorandb://admin:password@swaraj.db.liorandb.com:443/production";
      const metadata = getSanitizedConnectionMetadata(uri);

      assert.equal(metadata.transport, "grpc");
    });

    it("forces transport: grpc and allowHttpFallback: false in config parsing", () => {
      const uri = "liorandb://admin:password@swaraj.db.liorandb.com:443/production";
      const { parsed } = parseAndClassifyConnection(uri);

      assert.equal(parsed.transport, "grpc");
      assert.equal(parsed.allowHttpFallback, false);
    });

    it("rejects connection URIs requesting transport=http with ConfigurationError", () => {
      const uri = "liorandb://admin:password@swaraj.db.liorandb.com:443/production?transport=http";

      assert.throws(
        () => validateConnectionTarget(uri),
        (err: unknown) => {
          assert.ok(err instanceof ConfigurationError);
          assert.match(err.message, /exclusively over gRPC/);
          assert.match(err.message, /not supported/);
          return true;
        },
      );
    });

    it("rejects connection URIs requesting allowHttpFallback=true with ConfigurationError", () => {
      const uri = "liorandb://admin:password@swaraj.db.liorandb.com:443/production?allowHttpFallback=true";

      assert.throws(
        () => validateConnectionTarget(uri),
        (err: unknown) => {
          assert.ok(err instanceof ConfigurationError);
          assert.match(err.message, /exclusively over gRPC/);
          assert.match(err.message, /HTTP fallback cannot be enabled/);
          return true;
        },
      );
    });

    it("permits connection URIs explicitly specifying transport=grpc", () => {
      const uri = "liorandb://admin:password@swaraj.db.liorandb.com:443/production?transport=grpc";
      const metadata = validateConnectionTarget(uri);

      assert.equal(metadata.transport, "grpc");
    });

    it("configures LioranDBClient instances with transport: grpc and allowHttpFallback: false", () => {
      const client = new LioranDBClient(
        "liorandb://admin:password@swaraj.db.liorandb.com:443/production",
        {
          logoutOnClose: false,
          transport: "grpc",
          allowHttpFallback: false,
        },
      );

      assert.equal(client.options.transport, "grpc");
      assert.equal(client.options.allowHttpFallback, false);
    });

    it("maps ConnectionError cleanly with notice that gRPC transport failed and HTTP fallback is disabled", () => {
      const err = new ConnectionError("The LioranDB server refused the connection.");
      const mapped = mapStudioError(err);

      assert.equal(mapped.title, "Connection failure");
      assert.match(mapped.message, /refused the connection/);
      assert.match(mapped.message, /HTTP fallback disabled/);
    });

    it("maps ConnectionError with grpcStatusName detail when available", () => {
      const err = new ConnectionError("The LioranDB server is unavailable.", {
        grpcStatusCode: 14,
        grpcStatusName: "UNAVAILABLE",
      } as unknown as Record<string, unknown>);
      const mapped = mapStudioError(err);

      assert.equal(mapped.title, "Connection failure");
      assert.match(mapped.message, /gRPC: UNAVAILABLE/);
      assert.match(mapped.message, /HTTP fallback disabled/);
    });
  });
});
