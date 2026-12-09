import test from "node:test";
import assert from "node:assert/strict";

import {
  runDoctor,
  formatDoctorReport,
  doctorChecks,
  EXIT,
} from "../build/api/doctor.js";
import { baselineEnv, withEnv, withFetch, jsonResponse } from "./helpers.js";

baselineEnv();

const okRow = () => jsonResponse(200, { result: [{ sys_id: "1" }] });
const forbidden = () =>
  jsonResponse(403, { error: { message: "ACL restricts" } });
const unauthorized = () =>
  jsonResponse(401, { error: { message: "User Not Authenticated" } });

test("healthy path — configured, reachable, every capability achievable (exit 0)", async () => {
  await withFetch(okRow, async () => {
    const r = await runDoctor();
    assert.equal(r.status, "healthy");
    assert.equal(EXIT[r.status], 0);
    // config stage
    assert.equal(r.config.configured, true);
    assert.equal(r.config.user, "alice");
    assert.deepEqual(r.config.missing, []);
    // connectivity stage
    assert.ok(r.connection);
    assert.equal(r.connection.ok, true);
    assert.equal(r.connection.status, 200);
    // capability stage
    assert.ok(r.capabilities);
    assert.equal(r.capabilities.degraded, false);
    // the report never leaks the password
    const text = formatDoctorReport(r);
    assert.ok(!text.includes("s3cret"));
    assert.match(text, /Healthy/);
    assert.match(text, /Connectivity/);
    assert.match(text, /Capabilities/);
  });
});

test("not configured — no instance/user/password for the active profile (exit 2)", async () => {
  await withEnv(
    { SN_INSTANCE: undefined, SN_USER: undefined, SN_PASSWORD: undefined },
    async () => {
      // No network call should be attempted when nothing is configured.
      await withFetch(
        () => {
          throw new Error("fetch must not be called when unconfigured");
        },
        async () => {
          const r = await runDoctor();
          assert.equal(r.status, "not_configured");
          assert.equal(EXIT[r.status], 2);
          assert.equal(r.config.configured, false);
          assert.deepEqual(r.config.missing, ["instance", "user", "password"]);
          assert.equal(r.connection, undefined);
          assert.equal(r.capabilities, undefined);
          const text = formatDoctorReport(r);
          assert.match(text, /not configured|missing/i);
          assert.ok(text.includes("(not set)"));
        },
      );
    },
  );
});

test("401 on the connectivity probe — degraded, capabilities skipped (exit 1)", async () => {
  await withFetch(unauthorized, async () => {
    const r = await runDoctor();
    assert.equal(r.status, "degraded");
    assert.equal(EXIT[r.status], 1);
    assert.ok(r.connection);
    assert.equal(r.connection.ok, false);
    assert.equal(r.connection.status, 401);
    // The capability preflight must not run once the instance is unreachable.
    assert.equal(r.capabilities, undefined);
    const text = formatDoctorReport(r);
    assert.match(text, /authentication failed \(401\)/);
  });
});

test("reachable but a restricted table degrades a capability (exit 1)", async () => {
  await withFetch(
    (url) =>
      new URL(url).pathname.includes("/table/sys_security_acl")
        ? forbidden()
        : okRow(),
    async () => {
      const r = await runDoctor();
      assert.equal(r.status, "degraded");
      assert.equal(EXIT[r.status], 1);
      assert.equal(r.connection.ok, true);
      assert.ok(r.capabilities);
      assert.equal(r.capabilities.degraded, true);
      assert.equal(r.capabilities.capabilities.acl_audit.achievable, false);
      const text = formatDoctorReport(r);
      assert.match(text, /Degraded/);
      assert.match(text, /acl_audit/);
    },
  );
});

test("403 on the connectivity probe is reported structurally, not thrown", async () => {
  await withFetch(forbidden, async () => {
    const r = await runDoctor();
    assert.equal(r.status, "degraded");
    assert.equal(r.connection.status, 403);
    const text = formatDoctorReport(r);
    assert.match(text, /access forbidden \(403\)/);
  });
});

test("a transport failure during the capability preflight degrades, never crashes", async () => {
  // First call (connectivity probe on sys_user) succeeds; a later table read
  // throws a non-HTTP transport error, which checkCapabilities re-throws.
  await withFetch(
    (url) => {
      if (new URL(url).pathname.endsWith("/table/sys_user")) return okRow();
      throw new TypeError("network down");
    },
    async () => {
      const r = await runDoctor();
      assert.equal(r.status, "degraded");
      assert.equal(EXIT[r.status], 1);
      assert.equal(r.connection.ok, true);
      assert.equal(r.capabilities, undefined);
      assert.match(r.summary, /capability preflight failed/);
    },
  );
});

test("EXIT maps each status onto its documented process code", () => {
  assert.deepEqual(EXIT, { healthy: 0, degraded: 1, not_configured: 2 });
});

const noFetch = () => {
  throw new Error("fetch must not be called");
};

test("a custom domain missing from SN_ALLOWED_HOSTS is refused offline with the exact fix (exit 2)", async () => {
  await withEnv(
    {
      SN_INSTANCE: "https://ITSM.example.org/",
      SN_ALLOWED_HOSTS: undefined,
    },
    async () => {
      await withFetch(noFetch, async () => {
        const r = await runDoctor();
        assert.equal(r.status, "not_configured");
        assert.equal(EXIT[r.status], 2);
        assert.equal(r.config.configured, true);
        assert.ok(r.config.hostRefused);
        assert.match(
          r.config.hostRefused.message,
          /not a \*\.service-now\.com/,
        );
        assert.match(r.hint, /SN_ALLOWED_HOSTS=itsm\.example\.org /);
        assert.equal(r.connection, undefined);
        const host = doctorChecks(r).find((c) => c.name === "host");
        assert.equal(host.ok, false);
        assert.match(host.hint, /SN_ALLOWED_HOSTS=itsm\.example\.org/);
        const text = formatDoctorReport(r);
        assert.match(text, /host refused/);
        // The summary already ends with the fix, so no second "Fix:" line.
        assert.equal(text.split("SN_ALLOWED_HOSTS=itsm.example.org").length, 2);
        assert.doesNotMatch(text, /^Fix:/m);
      });
    },
  );
});

test("a custom domain listed in SN_ALLOWED_HOSTS passes the host check", async () => {
  await withEnv(
    {
      SN_INSTANCE: "itsm.example.org",
      SN_ALLOWED_HOSTS: "itsm.example.org",
    },
    async () => {
      await withFetch(okRow, async () => {
        const r = await runDoctor();
        assert.equal(r.config.hostRefused, undefined);
        assert.equal(r.status, "healthy");
        assert.ok(!doctorChecks(r).some((c) => c.name === "host"));
      });
    },
  );
});

test("a refused host and missing credentials are reported together", async () => {
  await withEnv(
    {
      SN_INSTANCE: "itsm.example.org",
      SN_ALLOWED_HOSTS: undefined,
      SN_USER: undefined,
      SN_PASSWORD: undefined,
    },
    async () => {
      await withFetch(noFetch, async () => {
        const r = await runDoctor();
        assert.equal(r.status, "not_configured");
        assert.match(
          r.summary,
          /missing: user, password; instance host refused/,
        );
        assert.match(r.hint, /SN_ALLOWED_HOSTS=itsm\.example\.org/);
        assert.match(r.hint, /SN_USER\/SN_PASSWORD/);
      });
    },
  );
});

test("oauth without a grant points an SSO user to `login` instead of a password", async () => {
  await withEnv(
    {
      SN_AUTH: "oauth",
      SN_OAUTH_GRANT: undefined,
      SN_OAUTH_CLIENT_ID: undefined,
      SN_USER: undefined,
      SN_PASSWORD: undefined,
    },
    async () => {
      await withFetch(noFetch, async () => {
        const r = await runDoctor();
        assert.equal(r.status, "not_configured");
        assert.deepEqual(r.config.missing, [
          "oauth_client_id",
          "user",
          "password",
        ]);
        assert.match(
          r.hint,
          /password \(the default while SN_OAUTH_GRANT is unset\)/,
        );
        assert.match(r.hint, /SSO/);
        assert.match(r.hint, /servicenow-mcp-ai login/);
      });
    },
  );
});

test("an explicit password grant is not called the default", async () => {
  await withEnv(
    {
      SN_AUTH: "oauth",
      SN_OAUTH_GRANT: "password",
      SN_OAUTH_CLIENT_ID: undefined,
    },
    async () => {
      await withFetch(noFetch, async () => {
        const r = await runDoctor();
        assert.match(r.hint, /^The OAuth grant is password, which needs/);
        assert.match(r.hint, /servicenow-mcp-ai login/);
      });
    },
  );
});

test("a refresh_token grant without a token points to `login`", async () => {
  await withEnv(
    {
      SN_AUTH: "oauth",
      SN_OAUTH_GRANT: "refresh_token",
      SN_OAUTH_CLIENT_ID: "cid",
      SN_OAUTH_REFRESH_TOKEN: undefined,
    },
    async () => {
      await withFetch(noFetch, async () => {
        const r = await runDoctor();
        assert.deepEqual(r.config.missing, ["oauth_refresh_token"]);
        assert.match(r.hint, /run `npx servicenow-mcp-ai login`/);
      });
    },
  );
});
