# Job Application Registration Fee & Payment System

Online registration fees for job applications and job fairs. The admin decides for each job whether it is free or paid and what the fee is. Payments go through **Razorpay**, which handles UPI, Google Pay, PhonePe, Paytm, UPI QR, debit and credit cards, net banking and wallets. Payment status is set **only** after the payment is checked server to server with the gateway.

Stack: Node.js 22.13 or later, Express, SQLite (`node:sqlite`), PDFKit, ExcelJS. There is no build step.

## Quick start (sandbox, no gateway account needed)

```bash
npm install
cp .env.example .env
npm run seed-demo                                   # optional: 4 example jobs (Free, ₹100, ₹200, ₹500) + 1 job fair (₹150, 500 seats)
npm run create-admin -- admin@yourdomain.in "Your Name"
npm start                                           # http://localhost:3000, admin at /admin
npm test                                            # 38 end-to-end tests
```

`GATEWAY=emulator` runs a built-in **sandbox gateway emulator** (`src/gateway/emulator.js`). It uses Razorpay's protocol: Orders, Payments and Refunds APIs with Basic auth, a hosted checkout that returns a signed response, and HMAC-signed webhooks with event IDs. On its checkout page you choose the method (UPI app, QR, card, net banking, wallet), the result (success, bank failure or cancel) and how the webhook arrives (immediately, delayed, or lost). The emulator is never loaded in live mode.

## The 3-stage path to live payments

| Stage | Settings | Purpose |
|---|---|---|
| 1. Emulator | `PAYMENT_MODE=sandbox GATEWAY=emulator` | Development and automated tests |
| 2. Razorpay Test Mode | `PAYMENT_MODE=sandbox GATEWAY=razorpay`, `rzp_test_` keys | Test against the real gateway. **Required before going live.** |
| 3. Live | `PAYMENT_MODE=live GATEWAY=razorpay`, `rzp_live_` keys, `ENABLE_LIVE_PAYMENTS=I_UNDERSTAND_REAL_MONEY`, `https://` BASE_URL | Real money |

The server **refuses to start** if the settings don't match: test keys in live mode, live keys in sandbox, or live mode without HTTPS, the enable flag or real secrets.

### Stage 2: Razorpay Test Mode
1. Create a Razorpay account. Under **Test Mode → Account & Settings → API Keys**, generate a key and put `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET` in `.env`.
2. **Webhooks → Add new webhook.** URL: `https://<your-domain>/webhooks/razorpay`. Choose a strong secret and put it in `RAZORPAY_WEBHOOK_SECRET`. Events: `payment.captured`, `payment.failed`, `payment.authorized`, `order.paid`, `refund.created`, `refund.processed`, `refund.failed`. For local testing you need a public tunnel URL.
3. **Payment capture → Automatic.** The server also captures authorised payments itself as a fallback.
4. Run through the checklist below with Razorpay's test UPI IDs and test cards.

### Sandbox acceptance checklist (do these in Stage 2 before going live)
- [ ] Free job: submit gives an Application ID and an acknowledgement PDF, with no payment step
- [ ] Paid job: apply, review (full fee and refund policy shown), Pay Now, pay by UPI, card, net banking and wallet. Status becomes **Payment Successful**, and the receipt and acknowledgement PDFs download
- [ ] Failed payment shows **Payment Failed**. Retrying on the same order works
- [ ] Close the tab right after paying: within about 1 minute the webhook or background check marks the payment successful
- [ ] Admin → Webhooks shows the deliveries with valid signatures
- [ ] Full and partial refunds from the admin go from **Refund Initiated** to **Refund Completed**
- [ ] Change a job's fee: older applications keep their original fee
- [ ] CSV and Excel exports open correctly
- [ ] Payment deadline passes: application shows **Payment Expired** and Pay Now is refused

### Stage 3: go live
Complete Razorpay KYC and website verification. Razorpay checks that the refund, terms, privacy and contact pages exist; they are at `/refund-policy`, `/terms`, `/privacy` and `/contact`. Generate **live** keys, set up the live-mode webhook again (live and test modes have separate webhooks and secrets), then set the stage-3 variables. Run the app behind HTTPS (nginx or Caddy) with `TRUST_PROXY=true`, back up `data/app.db` regularly, and keep `.env` out of version control.

## How the workflow maps to the spec

1. Candidate picks a job (`/`, `/jobs/:id`) and fills in the form. A draft is created **with a snapshot of the job's current fee, deadline, refund policy and instructions**.
2. The review page (`/a/<private-token>`) shows the details, the **total payable**, the refund policy and the instructions. The candidate must tick the fee and refund-policy box.
3. **Pay Now** makes the server create (or reuse) one Razorpay order for the snapshot amount. The browser never supplies the amount.
4. The candidate pays in Razorpay Checkout. Card, UPI PIN and bank details are entered only there.
5. The **webhook** is checked against the HMAC signature in `X-Razorpay-Signature` and de-duplicated by `X-Razorpay-Event-Id`. The payment is then **fetched again from the Razorpay API** before anything is recorded.
6. The browser return (`/payments/callback`) is used only to find the order and trigger the same server-side API check. A forged or valid signature on its own changes nothing.
7. On a captured payment with the right amount: **Payment Successful**, the Application ID (`APP-YYYY-JJJ-NNNNNN`) and receipt number (`RCT-YYYYMMDD-NNNNNN`) are issued, and an email is sent with both PDFs.
8. Free jobs skip steps 3–6.

### Duplicate protection
- One application per job per email and per mobile, enforced by database unique keys. A repeat attempt gets the resume link **emailed** to the registered address; it is never shown on screen.
- At most one open order per application (partial unique index plus a per-application lock), so double clicks and several tabs reuse the same order.
- One row per gateway payment ID. Webhook event IDs are de-duplicated. At most one counted successful payment per application.
- Any extra captured payment (a double payment, or one started after the deadline) is **refunded automatically** and logged.

### Statuses
Payment Pending, Payment Successful, Payment Failed, Payment Expired, Refund Initiated, Refund Completed, Refund Failed, plus "Free – No Payment Required" for free jobs.

### Background reconciliation (every 60s)
- Re-checks open orders with the gateway, which recovers lost webhooks and closed tabs.
- Updates in-progress refunds.
- Expires overdue applications, checking with the gateway first so a payment made before the deadline is never lost.

## Job fairs
In **Admin → Jobs → Publish a job fair**, a listing can be a job fair registration instead of a job vacancy. It has a start and end time, a venue and an optional **seat capacity**. Fees work exactly as they do for jobs (free or paid, per listing).
- Candidates see the date, venue and seats left, and register with the same form, review, pay and confirm flow. The acknowledgement PDF becomes a *Job Fair Registration Acknowledgement* with the event date and venue, to show at the venue.
- A seat is taken only when a registration is **confirmed**: payment successful, or a free registration submitted. A fully refunded registration gives its seat back.
- When the fair is full, new registrations and Pay Now are refused. If two people are both on the checkout page for the last seat, the second payment is **refunded automatically** and logged.
- Registrations close when the last date passes or the fair starts.

## Admin (`/admin`)
- **Payments:** totals (gross and net), today, this month, successful, pending, failed, expired, refunds, and job-wise revenue. Transaction history can be searched by transaction ID, candidate name, Application ID or anything else, and filtered by job, status and date range (IST). Downloads in **Excel and CSV**, with spreadsheet formula injection neutralised.
- **Payment detail:** receipt PDF, re-check with the gateway, **refund through Razorpay** (full or partial, reason required, only up to the refundable balance, one refund at a time) and refund history with a status check.
- **Jobs:** Free or Paid, fee in INR, payment deadline, refund policy and payment instructions. Fee history is kept. Fee changes apply to new applications only. There is an option to apply a new deadline to existing unpaid applications, which also **reopens expired ones** if the new deadline is in the future; their fee never changes. Wording that claims government approval is rejected unless you enter a formal authorisation reference and confirm you hold it.
- **Refunds, Applications, Grievances** (ticketed, with status and notes), **Settings** (business, contact and grievance details).
- **Audit log:** append-only, with database triggers blocking edits and deletes. Also webhook deliveries and candidate emails.

## Running in production
- **Docker:** `docker build -t jobportal .` then `docker run -d --env-file .env -p 3000:3000 -v jobportal-data:/app/data jobportal`. It runs as a non-root user with a built-in health check.
- **Without Docker:** use `npm start` under systemd or pm2. Put nginx or Caddy in front for HTTPS and set `TRUST_PROXY=true`.
- **Health check:** `GET /healthz` returns `{"ok":true,"mode":"..."}` (503 if the database is unavailable). Point your uptime monitor at it.
- **Graceful shutdown:** on SIGTERM the server stops taking new requests, lets in-flight payment calls finish, and closes the database cleanly.
- **Backups:** `npm run backup` writes a consistent, integrity-checked copy to `data/backups/` and keeps the newest 30 (`BACKUP_KEEP`). It is safe to run while the server is up. Schedule it, for example with cron: `15 2 * * * cd /app && npm run backup`. Copy the backups off the server.
- **Database upgrades:** schema migrations run automatically at startup (tracked in `PRAGMA user_version`). Back up first.
- **CI:** `.github/workflows/test.yml` runs the full test suite on every push.

## Security notes
- No card, CVV, UPI PIN or bank credentials ever reach this server. Only the gateway IDs, method type, card network or type, and last 4 digits are stored.
- Secrets come only from `.env`. Admin passwords are hashed with scrypt. Sessions are server-side with httpOnly, SameSite=Strict cookies and expire after 8 hours. Every form has a CSRF token. Login, apply, pay and track are rate-limited.
- Strict CSP with nonces, `frame-ancestors 'none'`, nosniff, and HSTS on HTTPS.
- Candidate pages are reached through unguessable 192-bit links. Tracking requires Application ID, email and mobile together.
- Webhook signatures are compared in constant time. Webhook processing errors return 500 so Razorpay retries.

## Before you launch, also
- Replace the placeholder business, contact and grievance details in **Admin → Settings**, and review the terms and privacy text in `src/routes/public.js` with your legal adviser.
- Charging candidates registration fees is regulated in some contexts. Make sure your fee model complies with applicable laws and with Razorpay's acceptable-use policy for recruitment businesses.
- `npm audit` reports advisories in ExcelJS's dependencies (`unzipper`, `glob`, `uuid`). They concern reading or unzipping archives. This app only **writes** workbooks and never parses uploaded files, but keep an eye out for an ExcelJS update.
