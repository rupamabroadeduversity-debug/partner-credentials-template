# PortalAE Partner Credentials Tool

Internal staff tool for onboarding PortalAE partners. Staff enter a partner's details, preview the
credentials email, and then:

- **Send Email**: the server builds the email and sends it through the company SMTP mailbox, then
  saves a copy in its Sent folder.
- **Add To Sheet**: records the partner in the partner Google Sheet (columns A–G: company, email,
  phone, country, portal link, password, BDM). The BDM is internal: it is never put in the email or
  the WhatsApp copy.
- **Copy WhatsApp Credentials**: copies a WhatsApp-formatted summary to the clipboard.

## Requirements

- Node.js 20 or newer
- An SMTP/IMAP mailbox (Hostinger by default)
- A Google Cloud service account with **Editor** access to the partner Google Sheet

## Setup

```bash
npm ci
cp .env.example .env   # then fill in every REQUIRED value
npm test
npm start
```

Open `http://localhost:3000/`. There is no login screen.

The server checks its configuration at startup. If a required variable is missing, it prints the
list and exits instead of failing later on a request.

## Deploying to production

1. Set every variable from `.env.example` in the host's secret store. Never commit `.env` or the
   service-account key.
2. On a hosting platform, pass the Google key as `GOOGLE_SERVICE_ACCOUNT_JSON` (raw or base64 JSON)
   rather than as a file.
3. Serve the tool over **HTTPS** only. Partner passwords travel in requests.
4. Set `NODE_ENV=production`. Behind a proxy or load balancer, also set `TRUST_PROXY=1`.
5. **Restrict access**: set `ALLOWED_IPS` to your office/VPN IPs, or put the tool behind your
   network or hosting platform's access controls. With neither, anyone who finds the URL can use it
   (within the limits below).
6. Point the platform's health check at `GET /healthz`.
7. Run a **single instance**. Sheet writes and rate limits are kept in memory, so several
   instances would each have their own.

The app also works under the `/partner-credential/` path prefix.

### Vercel

Vercel imports `server.js` and serves its default export. No `vercel.json` is needed.

1. In **Project → Settings → Environment Variables** (Production), add every REQUIRED variable from
   `.env.example`. `service-account.json` is not in git, so supply the Google key as
   `GOOGLE_SERVICE_ACCOUNT_JSON`. To copy it base64-encoded to the clipboard (Windows):
   ```bash
   node -e "process.stdout.write(require('fs').readFileSync('service-account.json').toString('base64'))" | clip
   ```
2. Redeploy. Environment variable changes apply only to new deployments.
3. If a variable is missing, the site shows **"Service not configured"** with the missing variable
   names (never their values) instead of crashing.
4. Rate limits are kept in memory per function instance, so on Vercel they are best-effort.

## Security model (no login)

- **The email content is fixed by the server.** The browser sends only the partner fields. The
  server renders the email from the template in the page, so callers cannot send their own HTML,
  subject, sender or extra recipients. The recipient must be one valid address.
- **Limits**: emails per visitor IP (`RATE_LIMIT_SEND_PER_15MIN`), a daily cap across all visitors
  (`RATE_LIMIT_SEND_PER_DAY`), and sheet rows per visitor IP (`RATE_LIMIT_SHEET_PER_15MIN`).
- **Cross-site protection**: the API accepts only same-origin JSON requests, so another website
  cannot make a visitor's browser send emails or write rows.
- **Optional network allow-list**: `ALLOWED_IPS`.
- Only the generator page is served. No other project file (keys, `.env`, source) is reachable.
- The portal link, commission password and MOU link come from the server (`PORTAL_LINK`,
  `COMMISSION_PASSWORD`, `MOU_LINK`). The page loads them from `GET /api/config`.
- Sheet values are written as `RAW`, so input is never evaluated as a spreadsheet formula.
- A strict Content-Security-Policy allows only the page's own inline script (pinned by SHA-256
  hash), and the preview renders in a sandboxed iframe. Partner input is HTML-escaped.
- Responses never include internal error details. Each error carries a `requestId` that matches
  the server's JSON log line.

## Operations

- **Logs**: one JSON object per line on stdout/stderr. Events include `server.started`,
  `smtp.verified`, `email.sent` (recipient and client IP), `sheet.row_added`, `access.denied_ip`
  and `request.failed`. Passwords are never logged.
- **Changing the commission password, portal link or MOU link**: update the environment variable and
  restart. The page picks up the new value automatically.
- **Editing the email**: edit the `<script type="text/plain" id="email-template">` block in
  `partner-credentials-generator.html`. The preview and the sent email both use it.
- **Tests**: `npm test` runs the HTTP-level test suite (no network calls; services are faked).
