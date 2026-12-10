import "dotenv/config";
import express from "express";
import helmet from "helmet";
import { rateLimit } from "express-rate-limit";
import { google } from "googleapis";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomUUID } from "node:crypto";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Written as new URL(..., import.meta.url) so Vercel's file tracer bundles the page with the function.
const PAGE_FILE = fileURLToPath(new URL("./partner-credentials-generator.html", import.meta.url));
const EMAIL_PATTERN = /^[^\s@,;<>()"']+@[^\s@,;<>()"']+\.[^\s@,;<>()"']{2,}$/;
const MAX_FIELD_LENGTH = 200;
const WINDOW_15_MIN = 15 * 60 * 1000;
const WINDOW_1_DAY = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

function toBool(value, fallback) {
  if (value === undefined || value === "") {
    return fallback;
  }
  return String(value).trim().toLowerCase() === "true";
}

function toInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function toList(value) {
  return String(value || "").split(",").map((item) => item.trim()).filter(Boolean);
}

function parseTrustProxy(value) {
  if (value === undefined || value === "" || value === "false") {
    return false;
  }
  if (value === "true") {
    return true;
  }
  const hops = Number.parseInt(value, 10);
  return Number.isFinite(hops) ? hops : value;
}

function loadServiceAccountCredentials(env, baseDir, errors) {
  const inline = env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim();
  if (inline) {
    try {
      const json = inline.startsWith("{") ? inline : Buffer.from(inline, "base64").toString("utf8");
      return { credentials: JSON.parse(json) };
    } catch {
      errors.push("GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON (or base64-encoded JSON)");
      return null;
    }
  }

  const keyFile = path.resolve(baseDir, env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE || "service-account.json");
  if (!fs.existsSync(keyFile)) {
    errors.push(`Google service account key file not found: ${keyFile} (set GOOGLE_SERVICE_ACCOUNT_KEY_FILE or GOOGLE_SERVICE_ACCOUNT_JSON)`);
    return null;
  }
  return { keyFile };
}

export function loadConfig(env = process.env, { baseDir = __dirname } = {}) {
  const errors = [];
  const required = (name) => {
    const value = env[name]?.trim();
    if (!value) {
      errors.push(`${name} is required`);
    }
    return value;
  };

  const isProduction = env.NODE_ENV === "production";
  const config = {
    isProduction,
    port: toInt(env.PORT, 3000),
    host: env.HOST || (isProduction ? "0.0.0.0" : "127.0.0.1"),
    // Vercel always sits behind exactly one proxy hop; trust it so rate limits see real client IPs.
    trustProxy: env.TRUST_PROXY !== undefined ? parseTrustProxy(env.TRUST_PROXY) : (env.VERCEL ? 1 : false),
    allowedIps: toList(env.ALLOWED_IPS),
    partner: {
      portalLink: env.PORTAL_LINK || "https://www.portalae.com",
      commissionPassword: env.COMMISSION_PASSWORD || "Ae@2026",
      mouLink: env.MOU_LINK || "https://mou.aeglobal.study"
    },
    smtp: {
      host: required("SMTP_HOST"),
      port: toInt(env.SMTP_PORT, 465),
      secure: toBool(env.SMTP_SECURE, true),
      user: required("SMTP_USER"),
      pass: required("SMTP_PASS")
    },
    imap: {
      host: env.IMAP_HOST || "imap.hostinger.com",
      port: toInt(env.IMAP_PORT, 993),
      secure: toBool(env.IMAP_SECURE, true),
      user: env.IMAP_USER || env.SMTP_USER,
      pass: env.IMAP_PASS || env.SMTP_PASS,
      sentFolder: env.IMAP_SENT_FOLDER || ""
    },
    mail: {
      from: env.MAIL_FROM || env.SMTP_USER,
      subject: env.MAIL_SUBJECT || "PortalAE Partner Portal Access Details"
    },
    sheet: {
      id: required("GOOGLE_SHEET_ID"),
      tab: env.GOOGLE_SHEET_TAB || "",
      auth: null
    },
    rateLimit: {
      sendPerIpPer15Min: toInt(env.RATE_LIMIT_SEND_PER_15MIN, 20),
      sendTotalPerDay: toInt(env.RATE_LIMIT_SEND_PER_DAY, 200),
      sheetPerIpPer15Min: toInt(env.RATE_LIMIT_SHEET_PER_15MIN, 40)
    }
  };

  if (!/^https?:\/\/\S+$/i.test(config.partner.portalLink)) {
    errors.push("PORTAL_LINK must be an http(s) URL");
  }
  if (!/^https?:\/\/\S+$/i.test(config.partner.mouLink)) {
    errors.push("MOU_LINK must be an http(s) URL");
  }

  config.sheet.auth = loadServiceAccountCredentials(env, baseDir, errors);

  if (errors.length) {
    const error = new Error(`Invalid configuration:\n  - ${errors.join("\n  - ")}`);
    error.code = "CONFIG_INVALID";
    throw error;
  }

  return config;
}

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

function log(level, event, fields = {}) {
  const line = JSON.stringify({ time: new Date().toISOString(), level, event, ...fields });
  (level === "error" ? console.error : console.log)(line);
}

// ---------------------------------------------------------------------------
// Page + email template
// ---------------------------------------------------------------------------

export function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Reads the generator page once. The email template is taken from the page's
 * <script type="text/plain" id="email-template"> block, so the browser preview and
 * the email the server sends always come from the same template.
 */
export function loadPage(file = PAGE_FILE) {
  const html = fs.readFileSync(file, "utf8");

  const templateMatch = /<script type="text\/plain" id="email-template">([\s\S]*?)<\/script>/.exec(html);
  if (!templateMatch) {
    throw new Error(`Email template block not found in ${file}`);
  }

  // Browsers hash an inline script after the HTML parser normalises CRLF/CR to LF.
  const scriptHashes = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => {
    const source = match[1].replace(/\r\n?/g, "\n");
    return `'sha256-${createHash("sha256").update(source, "utf8").digest("base64")}'`;
  });

  return { html, emailTemplate: templateMatch[1].replace(/\r\n?/g, "\n"), scriptHashes };
}

function renderEmailHtml(template, data) {
  let output = template;
  for (const [key, value] of Object.entries(data)) {
    output = output.replaceAll(`{{${key}}}`, escapeHtml(value));
  }
  return output;
}

function renderEmailText(data) {
  return [
    `Dear ${data.partner_name},`,
    "",
    "We are pleased to share your PortalAE access details.",
    "",
    `Company: ${data.company}`,
    `User Id: ${data.email}`,
    `Password: ${data.password}`,
    `Commission Password: ${data.commission_password}`,
    `MOU Link: ${data.mou_link}`,
    `Mobile: ${data.mobile}`,
    `Country: ${data.country}`,
    `State: ${data.state}`,
    `City: ${data.city}`,
    "",
    `Portal Access: ${data.portal_link}`,
    "",
    "Regards,",
    "PortalAE Team"
  ].join("\n");
}

// ---------------------------------------------------------------------------
// External services (SMTP, IMAP, Google Sheets)
// ---------------------------------------------------------------------------

function quoteSheetName(name) {
  return `'${String(name).replaceAll("'", "''")}'`;
}

function cellText(value) {
  return String(value ?? "").trim();
}

/** Serialises async tasks so concurrent sheet writes cannot claim the same row. */
function createSerialQueue() {
  let tail = Promise.resolve();
  return (task) => {
    const run = tail.then(task, task);
    tail = run.catch(() => {});
    return run;
  };
}

export function createServices(config) {
  const transporter = nodemailer.createTransport({
    host: config.smtp.host,
    port: config.smtp.port,
    secure: config.smtp.secure,
    auth: { user: config.smtp.user, pass: config.smtp.pass }
  });

  const messageBuilder = nodemailer.createTransport({
    streamTransport: true,
    buffer: true,
    newline: "unix"
  });

  const sheets = google.sheets({
    version: "v4",
    auth: new google.auth.GoogleAuth({
      ...config.sheet.auth,
      scopes: ["https://www.googleapis.com/auth/spreadsheets"]
    })
  });
  const spreadsheetId = config.sheet.id;
  const enqueueSheetWrite = createSerialQueue();

  async function findSentFolder(client) {
    if (config.imap.sentFolder) {
      return config.imap.sentFolder;
    }
    const mailboxes = await client.list();
    const sentMailbox = mailboxes.find((mailbox) => mailbox.specialUse === "\\Sent")
      || mailboxes.find((mailbox) => /(^|[./])sent($|[./])/i.test(mailbox.path))
      || mailboxes.find((mailbox) => /sent/i.test(mailbox.name));
    return sentMailbox?.path || "INBOX.Sent";
  }

  async function saveToSentFolder(mailOptions) {
    const client = new ImapFlow({
      host: config.imap.host,
      port: config.imap.port,
      secure: config.imap.secure,
      auth: { user: config.imap.user, pass: config.imap.pass },
      logger: false
    });

    await client.connect();
    try {
      const sentFolder = await findSentFolder(client);
      const raw = await messageBuilder.sendMail(mailOptions);
      await client.append(sentFolder, raw.message, ["\\Seen"], new Date());
      return sentFolder;
    } finally {
      await client.logout().catch(() => {});
    }
  }

  async function getTabs() {
    const spreadsheet = await sheets.spreadsheets.get({
      spreadsheetId,
      fields: "sheets.properties(sheetId,title)"
    });
    return spreadsheet.data.sheets?.map((sheet) => sheet.properties).filter(Boolean) || [];
  }

  async function resolveTab() {
    const tabs = await getTabs();
    if (!tabs.length) {
      throw new Error("No sheet tabs were found in the Google Sheet.");
    }
    if (config.sheet.tab) {
      const configured = tabs.find((tab) => tab.title === config.sheet.tab);
      if (!configured) {
        throw new Error(`Configured GOOGLE_SHEET_TAB "${config.sheet.tab}" does not exist in the sheet.`);
      }
      return configured;
    }
    return tabs[0];
  }

  async function findNextPartnerRow(tabTitle) {
    const result = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${quoteSheetName(tabTitle)}!A:G`,
      valueRenderOption: "FORMATTED_VALUE"
    });
    const rows = result.data.values || [];
    let lastPartnerRow = 1;

    rows.forEach((row, index) => {
      const rowNumber = index + 1;
      // Column E (portal link) is ignored: it may be pre-filled on empty rows.
      const hasPartnerData = [0, 1, 2, 3, 5, 6].some((column) => cellText(row[column]));
      if (rowNumber > 1 && hasPartnerData) {
        lastPartnerRow = rowNumber;
      }
    });

    return lastPartnerRow + 1;
  }

  async function copyPreviousRowFormat(sheetId, targetRow) {
    if (targetRow <= 2) {
      return;
    }
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [{
          copyPaste: {
            source: { sheetId, startRowIndex: targetRow - 2, endRowIndex: targetRow - 1 },
            destination: { sheetId, startRowIndex: targetRow - 1, endRowIndex: targetRow },
            pasteType: "PASTE_FORMAT",
            pasteOrientation: "NORMAL"
          }
        }]
      }
    });
  }

  function appendPartnerRow(values) {
    return enqueueSheetWrite(async () => {
      const tab = await resolveTab();
      const nextRow = await findNextPartnerRow(tab.title);
      await copyPreviousRowFormat(tab.sheetId, nextRow);
      const result = await sheets.spreadsheets.values.update({
        spreadsheetId,
        range: `${quoteSheetName(tab.title)}!A${nextRow}:G${nextRow}`,
        // RAW stores input as plain text, so values such as "=IMPORTXML(...)" or "+91..."
        // are never evaluated as formulas.
        valueInputOption: "RAW",
        requestBody: { values: [values] }
      });
      return { updatedRange: result.data.updatedRange || "", rowsAdded: result.data.updatedRows || 1 };
    });
  }

  return {
    sendMail: (mailOptions) => transporter.sendMail(mailOptions),
    saveToSentFolder,
    appendPartnerRow,
    verify: () => transporter.verify(),
    close: () => transporter.close()
  };
}

// ---------------------------------------------------------------------------
// HTTP app
// ---------------------------------------------------------------------------

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
    this.expose = true;
  }
}

function requireString(body, field, label) {
  const value = body?.[field];
  if (typeof value !== "string" || !value.trim()) {
    throw new HttpError(400, `${label} is required.`);
  }
  if (value.length > MAX_FIELD_LENGTH) {
    throw new HttpError(400, `${label} is too long.`);
  }
  return value.trim();
}

function optionalString(body, field, label) {
  const value = body?.[field];
  if (value === undefined || value === null || value === "") {
    return "";
  }
  return requireString(body, field, label);
}

function requireEmail(body, field, label) {
  const value = requireString(body, field, label);
  if (value.length > 254 || !EMAIL_PATTERN.test(value)) {
    throw new HttpError(400, `${label} must be a single valid email address.`);
  }
  return value;
}

function normaliseIp(ip) {
  return String(ip || "").replace(/^::ffff:/, "");
}

function limiter({ windowMs, limit, message, keyGenerator }) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { error: message },
    ...(keyGenerator ? { keyGenerator } : {})
  });
}

export function createApp(config, services, { page = loadPage() } = {}) {
  const app = express();
  app.disable("x-powered-by");
  // Strict routing keeps "/partner-credential" and "/partner-credential/" distinct,
  // so the trailing-slash redirect below cannot loop.
  app.set("strict routing", true);
  app.set("trust proxy", config.trustProxy);

  app.use((req, res, next) => {
    req.id = randomUUID();
    res.setHeader("X-Request-Id", req.id);
    next();
  });

  app.use(helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'none'"],
        scriptSrc: page.scriptHashes.length ? page.scriptHashes : ["'none'"],
        styleSrc: ["'unsafe-inline'"],
        imgSrc: ["'self'", "data:", "https:"],
        connectSrc: ["'self'"],
        frameSrc: ["'self'"],
        baseUri: ["'none'"],
        formAction: ["'none'"],
        frameAncestors: ["'none'"]
      }
    },
    strictTransportSecurity: config.isProduction
  }));

  // Liveness probe for the hosting platform (always reachable).
  app.get("/healthz", (req, res) => {
    res.json({ ok: true });
  });

  // Optional network restriction: when ALLOWED_IPS is set, only those addresses get in.
  if (config.allowedIps.length) {
    const allowed = new Set(config.allowedIps.map(normaliseIp));
    app.use((req, res, next) => {
      if (allowed.has(normaliseIp(req.ip))) {
        return next();
      }
      log("warn", "access.denied_ip", { requestId: req.id, ip: req.ip });
      return res.status(403).json({ error: "Access denied." });
    });
  }

  // Pages and API responses may carry partner credentials: never cache them.
  app.use((req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  const sendPage = (req, res) => {
    res.type("html").send(page.html);
  };
  app.get("/partner-credential", (req, res) => res.redirect(301, "/partner-credential/"));
  for (const prefix of ["", "/partner-credential"]) {
    app.get(`${prefix}/`, sendPage);
    app.get(`${prefix}/partner-credentials-generator.html`, sendPage);
  }

  const api = express.Router();

  // Block cross-site requests: a browser on another website cannot drive this API.
  api.use((req, res, next) => {
    if (req.method === "GET" || req.method === "HEAD") {
      return next();
    }
    const fetchSite = req.get("sec-fetch-site");
    if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
      throw new HttpError(403, "Cross-site requests are not allowed.");
    }
    const origin = req.get("origin");
    if (origin) {
      let originHost = "";
      try {
        originHost = new URL(origin).host;
      } catch {
        // fall through to rejection
      }
      if (originHost !== req.get("host")) {
        throw new HttpError(403, "Cross-site requests are not allowed.");
      }
    }
    if (!req.is("application/json")) {
      throw new HttpError(415, "Content-Type must be application/json.");
    }
    return next();
  });
  api.use(express.json({ limit: "20kb" }));

  api.get("/config", (req, res) => {
    res.json({
      portalLink: config.partner.portalLink,
      commissionPassword: config.partner.commissionPassword,
      mouLink: config.partner.mouLink
    });
  });

  const sendLimiters = [
    limiter({
      windowMs: WINDOW_15_MIN,
      limit: config.rateLimit.sendPerIpPer15Min,
      message: "Too many emails sent from this device. Try again later."
    }),
    // Global cap across all visitors, protecting the mailbox's sending reputation.
    limiter({
      windowMs: WINDOW_1_DAY,
      limit: config.rateLimit.sendTotalPerDay,
      message: "Daily email limit reached. Try again tomorrow.",
      keyGenerator: () => "all-clients"
    })
  ];

  api.post("/send-credentials", ...sendLimiters, async (req, res) => {
    // The server builds the email from these fields; callers cannot supply HTML,
    // a subject or extra recipients.
    const data = {
      partner_name: requireString(req.body, "partnerName", "Partner name"),
      company: requireString(req.body, "company", "Company"),
      email: requireEmail(req.body, "email", "Email"),
      password: requireString(req.body, "password", "Password"),
      mobile: requireString(req.body, "mobile", "Mobile"),
      country: optionalString(req.body, "country", "Country"),
      state: requireString(req.body, "state", "State"),
      city: requireString(req.body, "city", "City"),
      commission_password: config.partner.commissionPassword,
      mou_link: config.partner.mouLink,
      portal_link: config.partner.portalLink
    };
    const domain = config.smtp.user.split("@")[1] || "localhost";

    const mailOptions = {
      from: config.mail.from,
      to: data.email,
      subject: config.mail.subject,
      html: renderEmailHtml(page.emailTemplate, data),
      text: renderEmailText(data),
      messageId: `<${randomUUID()}@${domain}>`
    };

    const info = await services.sendMail(mailOptions);
    log("info", "email.sent", { requestId: req.id, ip: req.ip, to: data.email, messageId: info.messageId });

    try {
      const sentFolder = await services.saveToSentFolder(mailOptions);
      return res.json({ ok: true, messageId: info.messageId, sentSaved: true, sentFolder });
    } catch (error) {
      log("error", "email.sent_copy_failed", { requestId: req.id, message: error.message });
      return res.status(207).json({
        ok: true,
        messageId: info.messageId,
        sentSaved: false,
        warning: "Email sent, but a copy could not be saved to the Sent folder."
      });
    }
  });

  api.post("/add-to-sheet", limiter({
    windowMs: WINDOW_15_MIN,
    limit: config.rateLimit.sheetPerIpPer15Min,
    message: "Too many sheet updates from this device. Try again later."
  }), async (req, res) => {
    const row = [
      requireString(req.body, "company", "Company"),
      requireEmail(req.body, "email", "Email"),
      requireString(req.body, "mobile", "Phone"),
      requireString(req.body, "country", "Country").toUpperCase(),
      config.partner.portalLink,
      requireString(req.body, "password", "Password"),
      // BDM is recorded in the sheet only; it is never part of the partner email.
      requireString(req.body, "bdm", "BDM")
    ];

    const result = await services.appendPartnerRow(row);
    log("info", "sheet.row_added", { requestId: req.id, ip: req.ip, email: row[1], bdm: row[6], range: result.updatedRange });
    return res.json({ ok: true, ...result });
  });

  app.use("/api", api);
  app.use("/partner-credential/api", api);

  app.use((req, res) => {
    res.status(404).json({ error: "Not found." });
  });

  // eslint-disable-next-line no-unused-vars
  app.use((error, req, res, next) => {
    const status = error.status || error.statusCode || 500;
    if (status >= 500) {
      log("error", "request.failed", {
        requestId: req.id,
        method: req.method,
        path: req.path,
        message: error.message,
        stack: error.stack
      });
      return res.status(500).json({
        error: `Something went wrong. Reference: ${req.id}`,
        requestId: req.id
      });
    }
    const message = error.expose ? error.message : "Invalid request.";
    return res.status(status).json({ error: message, requestId: req.id });
  });

  return app;
}

// ---------------------------------------------------------------------------
// Serverless entry (Vercel)
// ---------------------------------------------------------------------------

/**
 * App served when the deployment is misconfigured: instead of crashing every request with an
 * opaque 500, it explains what is missing (variable names only, never values).
 */
export function createMisconfiguredApp(reason) {
  const app = express();
  app.disable("x-powered-by");
  app.use((req, res) => {
    res.status(503).setHeader("Cache-Control", "no-store");
    if (req.accepts(["html", "json"]) === "html") {
      return res.type("html").send(
        "<!DOCTYPE html><meta charset=\"utf-8\"><title>Service not configured</title>"
        + "<body style=\"font-family:system-ui,sans-serif;max-width:640px;margin:15vh auto;padding:0 20px\">"
        + "<h1>Service not configured</h1><p>The server is missing required settings:</p>"
        + `<pre style="white-space:pre-wrap;background:#f4f4f5;padding:12px;border-radius:8px">${escapeHtml(reason)}</pre>`
        + "<p>Add them in the hosting platform's Environment Variables, then redeploy.</p></body>"
      );
    }
    return res.json({ ok: false, error: "Service not configured.", detail: reason });
  });
  return app;
}

/** Builds the real app, or the misconfigured app if settings or files are missing. */
export function buildApp(env = process.env) {
  try {
    const config = loadConfig(env);
    return createApp(config, createServices(config));
  } catch (error) {
    log("error", "server.misconfigured", { message: error.message });
    return createMisconfiguredApp(error.message);
  }
}

// Vercel imports this file and serves its default export; it never runs `node server.js`.
// Elsewhere the app is only built on first use, so importing this module has no side effects.
let lazyApp;
const handler = process.env.VERCEL
  ? buildApp()
  : (req, res) => {
    lazyApp ??= buildApp();
    return lazyApp(req, res);
  };
export default handler;

// ---------------------------------------------------------------------------
// Startup (local / VPS / container: `npm start`)
// ---------------------------------------------------------------------------

function start() {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }

  const services = createServices(config);
  const app = createApp(config, services);
  const server = app.listen(config.port, config.host, () => {
    log("info", "server.started", {
      host: config.host,
      port: config.port,
      production: config.isProduction,
      ipAllowList: config.allowedIps.length > 0
    });
    log("info", "server.url", { url: `http://localhost:${config.port}/` });
  });

  services.verify()
    .then(() => log("info", "smtp.verified"))
    .catch((error) => log("error", "smtp.verify_failed", { message: error.message }));

  const shutdown = (signal) => {
    log("info", "server.stopping", { signal });
    server.close(() => {
      services.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  start();
}
