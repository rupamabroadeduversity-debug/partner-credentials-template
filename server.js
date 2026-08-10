import "dotenv/config";
import express from "express";
import { google } from "googleapis";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const app = express();
const port = Number(process.env.PORT || 3000);

app.use(express.json({ limit: "1mb" }));
app.use(express.static(__dirname));
app.use("/partner-credential", express.static(__dirname));

function requiredEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing ${name} in .env`);
  }
  return value;
}

function createTransporter() {
  return nodemailer.createTransport({
    host: requiredEnv("SMTP_HOST"),
    port: Number(process.env.SMTP_PORT || 465),
    secure: String(process.env.SMTP_SECURE || "true").toLowerCase() === "true",
    auth: {
      user: requiredEnv("SMTP_USER"),
      pass: requiredEnv("SMTP_PASS")
    }
  });
}

function createSheetsClient() {
  const keyFile = process.env.GOOGLE_SERVICE_ACCOUNT_KEY_FILE || "service-account.json";
  const auth = new google.auth.GoogleAuth({
    keyFile: path.resolve(__dirname, keyFile),
    scopes: ["https://www.googleapis.com/auth/spreadsheets"]
  });

  return google.sheets({ version: "v4", auth });
}

function sanitizeSheetValue(value) {
  return String(value || "").trim();
}

function quoteSheetName(name) {
  return `'${String(name).replaceAll("'", "''")}'`;
}

async function getSheetTabs(sheets, spreadsheetId) {
  const spreadsheet = await sheets.spreadsheets.get({
    spreadsheetId,
    fields: "sheets.properties(sheetId,title)"
  });

  return spreadsheet.data.sheets?.map((sheet) => sheet.properties).filter(Boolean) || [];
}

async function resolveSheetTab(sheets, spreadsheetId) {
  const configuredTab = process.env.GOOGLE_SHEET_TAB;
  const tabs = await getSheetTabs(sheets, spreadsheetId);
  const tabNames = tabs.map((tab) => tab.title).filter(Boolean);

  if (!tabNames.length) {
    throw new Error("No sheet tabs were found in the Google Sheet.");
  }

  if (configuredTab && tabNames.includes(configuredTab)) {
    return configuredTab;
  }

  return tabNames[0];
}

async function getSheetIdByTitle(sheets, spreadsheetId, sheetTab) {
  const tabs = await getSheetTabs(sheets, spreadsheetId);
  const tab = tabs.find((item) => item.title === sheetTab);

  if (tab?.sheetId === undefined) {
    throw new Error(`Could not find sheet tab: ${sheetTab}`);
  }

  return tab.sheetId;
}

async function findNextPartnerRow(sheets, spreadsheetId, sheetTab) {
  const result = await sheets.spreadsheets.values.get({
    spreadsheetId,
    range: `${quoteSheetName(sheetTab)}!A:F`,
    valueRenderOption: "FORMATTED_VALUE"
  });
  const rows = result.data.values || [];
  let lastPartnerRow = 1;

  rows.forEach((row, index) => {
    const rowNumber = index + 1;
    const hasPartnerData = [0, 1, 2, 3, 5].some((columnIndex) => {
      return sanitizeSheetValue(row[columnIndex]);
    });

    if (rowNumber > 1 && hasPartnerData) {
      lastPartnerRow = rowNumber;
    }
  });

  return lastPartnerRow + 1;
}

async function copyPreviousRowFormat(sheets, spreadsheetId, sheetTab, targetRow) {
  if (targetRow <= 2) {
    return;
  }

  const sheetId = await getSheetIdByTitle(sheets, spreadsheetId, sheetTab);
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId,
    requestBody: {
      requests: [
        {
          copyPaste: {
            source: {
              sheetId,
              startRowIndex: targetRow - 2,
              endRowIndex: targetRow - 1
            },
            destination: {
              sheetId,
              startRowIndex: targetRow - 1,
              endRowIndex: targetRow
            },
            pasteType: "PASTE_FORMAT",
            pasteOrientation: "NORMAL"
          }
        }
      ]
    }
  });
}

function buildMessageId() {
  const domain = String(process.env.SMTP_USER || "localhost").split("@")[1] || "localhost";
  return `<${randomUUID()}@${domain}>`;
}

function createMessageBuilder() {
  return nodemailer.createTransport({
    streamTransport: true,
    buffer: true,
    newline: "unix"
  });
}

async function findSentFolder(client) {
  if (process.env.IMAP_SENT_FOLDER) {
    return process.env.IMAP_SENT_FOLDER;
  }

  const mailboxes = await client.list();
  const sentMailbox = mailboxes.find((mailbox) => mailbox.specialUse === "\\Sent")
    || mailboxes.find((mailbox) => /(^|[./])sent($|[./])/i.test(mailbox.path))
    || mailboxes.find((mailbox) => /sent/i.test(mailbox.name));

  return sentMailbox?.path || "INBOX.Sent";
}

async function saveToSentFolder(mailOptions) {
  const client = new ImapFlow({
    host: process.env.IMAP_HOST || "imap.hostinger.com",
    port: Number(process.env.IMAP_PORT || 993),
    secure: String(process.env.IMAP_SECURE || "true").toLowerCase() === "true",
    auth: {
      user: process.env.IMAP_USER || requiredEnv("SMTP_USER"),
      pass: process.env.IMAP_PASS || requiredEnv("SMTP_PASS")
    },
    logger: false
  });

  await client.connect();
  try {
    const sentFolder = await findSentFolder(client);
    const builder = createMessageBuilder();
    const rawMessage = await builder.sendMail(mailOptions);
    await client.append(sentFolder, rawMessage.message, ["\\Seen"], new Date());
    return sentFolder;
  } finally {
    await client.logout().catch(() => {});
  }
}

app.post("/api/send-credentials", async (req, res) => {
  const { to, subject, html, text } = req.body || {};

  if (!to || !subject || !html) {
    return res.status(400).json({ error: "Recipient, subject, and HTML body are required." });
  }

  try {
    const transporter = createTransporter();
    const mailOptions = {
      from: process.env.MAIL_FROM || requiredEnv("SMTP_USER"),
      to,
      subject,
      html,
      text,
      messageId: buildMessageId()
    };
    const info = await transporter.sendMail(mailOptions);

    try {
      const sentFolder = await saveToSentFolder(mailOptions);
      return res.json({ ok: true, messageId: info.messageId, sentSaved: true, sentFolder });
    } catch (imapError) {
      return res.status(207).json({
        ok: true,
        messageId: info.messageId,
        sentSaved: false,
        warning: `Email sent, but could not save to Sent folder: ${imapError.message}`
      });
    }

  } catch (error) {
    return res.status(500).json({ error: error.message || "Email could not be sent." });
  }
});

app.post("/api/add-to-sheet", async (req, res) => {
  const { company, email, mobile, country, portalLink, password } = req.body || {};

  if (!company || !email || !mobile || !country || !portalLink || !password) {
    return res.status(400).json({
      error: "Company, email, phone, country, login, and password are required."
    });
  }

  try {
    const sheets = createSheetsClient();
    const spreadsheetId = process.env.GOOGLE_SHEET_ID || "1JVIxfih8gKJ0XpivrVxSdLh42fkpK53GHXS8IcKrBWQ";
    const sheetTab = await resolveSheetTab(sheets, spreadsheetId);
    const nextRow = await findNextPartnerRow(sheets, spreadsheetId, sheetTab);
    await copyPreviousRowFormat(sheets, spreadsheetId, sheetTab, nextRow);
    const values = [[
      sanitizeSheetValue(company),
      sanitizeSheetValue(email),
      sanitizeSheetValue(mobile),
      sanitizeSheetValue(country).toUpperCase(),
      sanitizeSheetValue(portalLink),
      sanitizeSheetValue(password)
    ]];

    const result = await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `${quoteSheetName(sheetTab)}!A${nextRow}:F${nextRow}`,
      valueInputOption: "USER_ENTERED",
      requestBody: { values }
    });

    return res.json({
      ok: true,
      updatedRange: result.data.updatedRange || "",
      rowsAdded: result.data.updatedRows || 1
    });
  } catch (error) {
    return res.status(500).json({ error: error.message || "Could not add details to Google Sheet." });
  }
});

app.listen(port, () => {
  console.log(`PortalAE email sender running at http://localhost:${port}`);
  console.log(`Open http://localhost:${port}/partner-credentials-generator.html`);
});
