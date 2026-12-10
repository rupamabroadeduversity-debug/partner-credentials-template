import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp, loadConfig } from "../server.js";

function makeConfig(overrides = {}) {
  return {
    isProduction: false,
    trustProxy: false,
    allowedIps: [],
    partner: { portalLink: "https://portal.example.com", commissionPassword: "Comm@123", mouLink: "https://mou.example.com" },
    smtp: { user: "sender@example.com" },
    mail: { from: "PortalAE <sender@example.com>", subject: "Fixed Subject" },
    rateLimit: { sendPerIpPer15Min: 1000, sendTotalPerDay: 1000, sheetPerIpPer15Min: 1000 },
    ...overrides
  };
}

const calls = { sendMail: [], saveToSentFolder: [], appendPartnerRow: [] };
const services = {
  sendMail: async (options) => {
    calls.sendMail.push(options);
    return { messageId: options.messageId };
  },
  saveToSentFolder: async (options) => {
    calls.saveToSentFolder.push(options);
    return "INBOX.Sent";
  },
  appendPartnerRow: async (row) => {
    calls.appendPartnerRow.push(row);
    return { updatedRange: "Partners!A5:G5", rowsAdded: 1 };
  }
};

async function startServer(config) {
  const app = createApp(config, services);
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

let main;

function request(urlPath, { body, method = body === undefined ? "GET" : "POST", headers = {}, baseUrl = main.baseUrl } = {}) {
  return fetch(`${baseUrl}${urlPath}`, {
    method,
    redirect: "manual",
    headers: {
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...headers
    },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body)
  });
}

const partner = {
  partnerName: "Rahul <b>Sharma</b>",
  company: "Acme & Co",
  email: "partner@example.org",
  password: "Secret@123",
  mobile: "+91 99999 99999",
  country: "india",
  state: "West Bengal",
  city: "Kolkata",
  bdm: "Prasanna"
};

before(async () => {
  main = await startServer(makeConfig());
});

after(() => new Promise((resolve) => main.server.close(resolve)));

beforeEach(() => {
  Object.values(calls).forEach((list) => list.splice(0));
});

describe("page delivery", () => {
  for (const pagePath of ["/", "/partner-credentials-generator.html", "/partner-credential/", "/partner-credential/partner-credentials-generator.html"]) {
    test(`serves the generator at ${pagePath} without a login`, async () => {
      const response = await request(pagePath);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("www-authenticate"), null);
      assert.match(await response.text(), /PortalAE Partner Credentials Generator/);
      assert.match(response.headers.get("content-security-policy"), /script-src 'sha256-/);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("x-powered-by"), null);
    });
  }

  test("redirects /partner-credential to the trailing-slash URL", async () => {
    const response = await request("/partner-credential");
    assert.equal(response.status, 301);
    assert.equal(response.headers.get("location"), "/partner-credential/");
  });

  test("health check responds", async () => {
    assert.equal((await request("/healthz")).status, 200);
  });

  for (const secretPath of ["/service-account.json", "/.env", "/server.js", "/package.json", "/partner-credential/service-account.json"]) {
    test(`does not expose ${secretPath}`, async () => {
      assert.equal((await request(secretPath)).status, 404);
    });
  }
});

describe("GET /api/config", () => {
  test("returns the server's portal link, commission password and MOU link", async () => {
    const response = await request("/api/config");
    assert.deepEqual(await response.json(), {
      portalLink: "https://portal.example.com",
      commissionPassword: "Comm@123",
      mouLink: "https://mou.example.com"
    });
  });
});

describe("POST /api/send-credentials", () => {
  test("builds the email on the server from the template", async () => {
    const response = await request("/api/send-credentials", { body: partner });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).sentSaved, true);

    const mail = calls.sendMail[0];
    assert.equal(mail.to, "partner@example.org");
    assert.equal(mail.subject, "Fixed Subject");
    assert.equal(mail.from, "PortalAE <sender@example.com>");
    assert.match(mail.html, /Rahul &lt;b&gt;Sharma&lt;\/b&gt;/);
    assert.doesNotMatch(mail.html, /<b>Sharma<\/b>/);
    assert.match(mail.html, /Acme &amp; Co/);
    assert.match(mail.html, /Comm@123/);
    assert.match(mail.html, /https:\/\/portal\.example\.com/);
    assert.doesNotMatch(mail.html, /\{\{\w+\}\}/, "all placeholders are filled");
    assert.match(mail.text, /Dear Rahul <b>Sharma<\/b>,/);
    assert.match(mail.text, /Commission Password: Comm@123/);
    assert.match(mail.html, /href="https:\/\/mou\.example\.com"/);
    assert.match(mail.text, /MOU Link: https:\/\/mou\.example\.com/);
    assert.doesNotMatch(mail.html, /Prasanna|BDM/, "BDM is internal and never emailed");
    assert.doesNotMatch(mail.text, /Prasanna|BDM/, "BDM is internal and never emailed");
  });

  test("ignores caller-supplied html, subject and recipients", async () => {
    const response = await request("/api/send-credentials", {
      body: { ...partner, html: "<h1>phish</h1>", subject: "Urgent", to: "victim@example.net", cc: "x@example.net" }
    });
    assert.equal(response.status, 200);
    const mail = calls.sendMail[0];
    assert.doesNotMatch(mail.html, /phish/);
    assert.equal(mail.subject, "Fixed Subject");
    assert.equal(mail.to, "partner@example.org");
    assert.equal(mail.cc, undefined);
  });

  test("also works under the /partner-credential prefix", async () => {
    assert.equal((await request("/partner-credential/api/send-credentials", { body: partner })).status, 200);
  });

  for (const email of ["a@b.com, c@d.com", "not-an-email", "a@b.com\nBcc: x@y.com", "", 42]) {
    test(`rejects email ${JSON.stringify(email)}`, async () => {
      const response = await request("/api/send-credentials", { body: { ...partner, email } });
      assert.equal(response.status, 400);
      assert.equal(calls.sendMail.length, 0);
    });
  }

  test("rejects a missing required field", async () => {
    const { city, ...rest } = partner;
    assert.equal((await request("/api/send-credentials", { body: rest })).status, 400);
  });

  test("rejects an over-long field", async () => {
    const response = await request("/api/send-credentials", { body: { ...partner, company: "x".repeat(201) } });
    assert.equal(response.status, 400);
  });

  test("rejects malformed JSON", async () => {
    assert.equal((await request("/api/send-credentials", { body: "{not json" })).status, 400);
  });

  test("returns 207 when the Sent copy fails", async () => {
    const original = services.saveToSentFolder;
    services.saveToSentFolder = async () => { throw new Error("IMAP down: internal detail"); };
    try {
      const response = await request("/api/send-credentials", { body: partner });
      const json = await response.json();
      assert.equal(response.status, 207);
      assert.equal(json.sentSaved, false);
      assert.doesNotMatch(json.warning, /internal detail/);
    } finally {
      services.saveToSentFolder = original;
    }
  });

  test("hides internal error details", async () => {
    const original = services.sendMail;
    services.sendMail = async () => { throw new Error("535 auth failed for sender@example.com"); };
    try {
      const response = await request("/api/send-credentials", { body: partner });
      const json = await response.json();
      assert.equal(response.status, 500);
      assert.doesNotMatch(json.error, /535|sender@example\.com/);
      assert.ok(json.requestId);
    } finally {
      services.sendMail = original;
    }
  });
});

describe("cross-site protection", () => {
  test("rejects a request from another website's Origin", async () => {
    const response = await request("/api/send-credentials", { body: partner, headers: { Origin: "https://evil.example" } });
    assert.equal(response.status, 403);
    assert.equal(calls.sendMail.length, 0);
  });

  test("rejects Sec-Fetch-Site: cross-site", async () => {
    const response = await request("/api/add-to-sheet", { body: partner, headers: { "Sec-Fetch-Site": "cross-site" } });
    assert.equal(response.status, 403);
    assert.equal(calls.appendPartnerRow.length, 0);
  });

  test("accepts a same-origin request", async () => {
    const response = await request("/api/send-credentials", {
      body: partner,
      headers: { Origin: main.baseUrl, "Sec-Fetch-Site": "same-origin" }
    });
    assert.equal(response.status, 200);
  });

  test("rejects a form-encoded (non-JSON) POST", async () => {
    const response = await fetch(`${main.baseUrl}/api/send-credentials`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "email=partner%40example.org"
    });
    assert.equal(response.status, 415);
  });
});

describe("POST /api/add-to-sheet", () => {
  test("appends a validated row using the server's portal link", async () => {
    const response = await request("/api/add-to-sheet", { body: { ...partner, portalLink: "https://evil.example" } });
    assert.equal(response.status, 200);
    assert.deepEqual(calls.appendPartnerRow[0], [
      "Acme & Co", "partner@example.org", "+91 99999 99999", "INDIA", "https://portal.example.com", "Secret@123", "Prasanna"
    ]);
  });

  test("rejects a missing field", async () => {
    const { password, ...rest } = partner;
    assert.equal((await request("/api/add-to-sheet", { body: rest })).status, 400);
    assert.equal(calls.appendPartnerRow.length, 0);
  });

  test("requires the BDM", async () => {
    const { bdm, ...rest } = partner;
    const response = await request("/api/add-to-sheet", { body: { ...rest, bdm: "   " } });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /BDM is required/);
    assert.equal(calls.appendPartnerRow.length, 0);
  });
});

describe("limits and network restriction", () => {
  test("enforces the global daily email cap", async () => {
    const capped = await startServer(makeConfig({
      rateLimit: { sendPerIpPer15Min: 1000, sendTotalPerDay: 2, sheetPerIpPer15Min: 1000 }
    }));
    try {
      const statuses = [];
      for (let i = 0; i < 3; i += 1) {
        statuses.push((await request("/api/send-credentials", { body: partner, baseUrl: capped.baseUrl })).status);
      }
      assert.deepEqual(statuses, [200, 200, 429]);
    } finally {
      await new Promise((resolve) => capped.server.close(resolve));
    }
  });

  test("ALLOWED_IPS blocks other addresses but keeps /healthz open", async () => {
    const restricted = await startServer(makeConfig({ allowedIps: ["10.0.0.1"] }));
    try {
      assert.equal((await request("/", { baseUrl: restricted.baseUrl })).status, 403);
      assert.equal((await request("/healthz", { baseUrl: restricted.baseUrl })).status, 200);
    } finally {
      await new Promise((resolve) => restricted.server.close(resolve));
    }
  });

  test("ALLOWED_IPS admits a listed address", async () => {
    const allowed = await startServer(makeConfig({ allowedIps: ["127.0.0.1"] }));
    try {
      assert.equal((await request("/", { baseUrl: allowed.baseUrl })).status, 200);
    } finally {
      await new Promise((resolve) => allowed.server.close(resolve));
    }
  });
});

describe("loadConfig", () => {
  test("fails fast listing every missing variable", () => {
    assert.throws(() => loadConfig({}, { baseDir: os.tmpdir() }), (error) => {
      for (const name of ["SMTP_HOST", "SMTP_USER", "SMTP_PASS", "GOOGLE_SHEET_ID"]) {
        assert.match(error.message, new RegExp(name));
      }
      return true;
    });
  });

  test("accepts a complete configuration without any login settings", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-test-"));
    fs.writeFileSync(path.join(dir, "service-account.json"), "{}");
    const loaded = loadConfig({
      SMTP_HOST: "smtp.example.com",
      SMTP_USER: "sender@example.com",
      SMTP_PASS: "x",
      GOOGLE_SHEET_ID: "sheet",
      NODE_ENV: "production",
      ALLOWED_IPS: "203.0.113.5, 198.51.100.7"
    }, { baseDir: dir });
    assert.equal(loaded.host, "0.0.0.0");
    assert.deepEqual(loaded.allowedIps, ["203.0.113.5", "198.51.100.7"]);
    assert.equal(loaded.partner.commissionPassword, "Ae@2026");
    assert.equal(loaded.partner.mouLink, "https://mou.aeglobal.study");
  });

  test("rejects a MOU_LINK that is not an http(s) URL", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pc-test-"));
    fs.writeFileSync(path.join(dir, "service-account.json"), "{}");
    assert.throws(() => loadConfig({
      SMTP_HOST: "smtp.example.com",
      SMTP_USER: "sender@example.com",
      SMTP_PASS: "x",
      GOOGLE_SHEET_ID: "sheet",
      MOU_LINK: "javascript:alert(1)"
    }, { baseDir: dir }), /MOU_LINK must be an http\(s\) URL/);
  });
});

describe("Vercel entry (default export)", () => {
  // Runs in a child process from an empty directory so the local .env is not loaded,
  // mirroring how Vercel imports server.js and serves its default export.
  const serverUrl = new URL("../server.js", import.meta.url).href;
  const script = `
    import http from "node:http";
    const { default: handler } = await import(${JSON.stringify(serverUrl)});
    const server = http.createServer(handler).listen(0, "127.0.0.1", async () => {
      const base = "http://127.0.0.1:" + server.address().port;
      const out = {};
      for (const p of ["/", "/healthz", "/api/config"]) {
        const r = await fetch(base + p, { headers: { Accept: p === "/" ? "text/html" : "application/json" } });
        out[p] = { status: r.status, body: (await r.text()).slice(0, 4000) };
      }
      console.log(JSON.stringify(out));
      server.close();
    });
  `;

  async function runAsVercel(extraEnv) {
    const { execFileSync } = await import("node:child_process");
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pc-vercel-"));
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, VERCEL: "1", NODE_ENV: "production", ...extraEnv };
    const output = execFileSync(process.execPath, ["--input-type=module", "-e", script], { cwd, env, encoding: "utf8" });
    return JSON.parse(output.trim().split("\n").pop());
  }

  test("exports a working app when configured", async () => {
    const result = await runAsVercel({
      SMTP_HOST: "smtp.example.com",
      SMTP_USER: "sender@example.com",
      SMTP_PASS: "x",
      GOOGLE_SHEET_ID: "sheet",
      GOOGLE_SERVICE_ACCOUNT_JSON: Buffer.from("{}").toString("base64")
    });
    assert.equal(result["/"].status, 200);
    assert.match(result["/"].body, /<title>PortalAE Credentials Generator<\/title>/);
    assert.equal(result["/healthz"].status, 200);
    assert.equal(result["/api/config"].status, 200);
  });

  test("explains missing settings instead of crashing", async () => {
    const result = await runAsVercel({});
    assert.equal(result["/"].status, 503);
    assert.match(result["/"].body, /Service not configured/);
    assert.match(result["/"].body, /SMTP_HOST is required/);
    assert.equal(result["/healthz"].status, 503);
  });
});
