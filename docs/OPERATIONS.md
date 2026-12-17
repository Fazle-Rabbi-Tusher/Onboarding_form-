# Running the portal

## What it needs

- **Netlify** for the site and the single `/api/*` function.
- **A Postgres database.** Supabase works well; only the database is used.
- **ICTechnology's Microsoft 365** to send email, through Microsoft Graph (no password, no
  SMTP). It sends two kinds of email, both from `portal@ictechnology.com.au`: sign-in codes,
  and requests to the helpdesk. No extra cost: the sender is a shared mailbox, which needs no
  licence. (Any SMTP service also works: set `MAIL_TRANSPORT=smtp` and `SMTP_URL` instead.)

## First deployment

0. **Microsoft 365 mail.** Do the steps under [Sending email from Microsoft 365](#sending-email-from-microsoft-365)
   first; they give you the three `GRAPH_*` values.
1. **Database.** Apply `supabase/migrations/` to the project (`supabase db push`, or paste the
   SQL into the SQL editor). Do **not** load `supabase/seed.sql`: it is fictional test data.
2. **Give the portal its own login.** In the SQL editor, with a long random password:

   ```sql
   alter role portal_app with login password '<random password>';
   ```

   The portal refuses to start if `DATABASE_URL` uses any other role. With the Supabase
   pooler the user name is `portal_app.<project-ref>`.
3. **Netlify environment variables** (scope: Functions). See `.env.example` for the list:

   | Name | Value |
   |---|---|
   | `PORTAL_ENV` | `production` |
   | `PORTAL_ORIGIN` | `https://portal.ictechnology.com.au` (exact origin, no path) |
   | `DATABASE_URL` | the project's pooler connection string (port 6543), with user `portal_app.<project-ref>` and the password from step 2 |
   | `PORTAL_SECRET` | output of `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"` |
   | `MAIL_TRANSPORT` | `graph` |
   | `MAIL_FROM` | `portal@ictechnology.com.au` |
   | `GRAPH_TENANT_ID` | Directory (tenant) ID |
   | `GRAPH_CLIENT_ID` | Application (client) ID of the portal mail app |
   | `GRAPH_CLIENT_SECRET` | that app's client secret **value** (mark it secret in Netlify) |
   | `HELPDESK_EMAIL` | optional, default `helpdesk@ictechnology.com.au` |
   | `STAFF_DOMAINS` | optional, default `ictechnology.com.au` |

   Outside local mode the database connection uses TLS. Graph is always reached over HTTPS.
4. **Deploy.** `netlify.toml` builds with `npm ci && npm run build` and sets the security headers.
5. **First company.** Sign in with your `@ictechnology.com.au` address, choose
   **Add a company**, enter its name and email domains, then add its licences with their
   totals and how many are in use.

## Sending email from Microsoft 365

The portal signs in to Microsoft as an app (an Entra app registration with a client secret)
and sends with Graph's `sendMail` as one shared mailbox. Exchange is told that this app may
send **only** as that mailbox, so a leaked secret cannot send as anyone else at ICTechnology.
You need an Exchange administrator and an Entra (Azure AD) administrator, or one person with both.

1. **Shared mailbox.** Exchange admin center → Recipients → Mailboxes → **Add a shared
   mailbox**: display name `ICTechnology Portal`, address `portal@ictechnology.com.au`.
   Recipients see that display name. A shared mailbox needs no licence. Optionally hide it
   from the address list.
2. **App registration.** Entra admin center → App registrations → **New registration**:
   name `ICTechnology Portal mail`, *Accounts in this organizational directory only*, no
   redirect URI. From its Overview copy the **Application (client) ID** and the
   **Directory (tenant) ID**. Under Certificates & secrets → **New client secret** (24 months),
   and copy its **Value** straight into Netlify; it is shown only once.

   **Do not** add the Graph `Mail.Send` *application* permission under API permissions.
   That grant would cover every mailbox in the tenant; step 3 grants it for this mailbox only.
3. **Let the app send as that mailbox only**, in Exchange Online PowerShell
   (`Install-Module ExchangeOnlineManagement`, then `Connect-ExchangeOnline`). The object ID is
   the app's **Enterprise applications** entry (not the App registration's object ID):

   ```powershell
   New-ServicePrincipal -AppId <client-id> -ObjectId <enterprise-app-object-id> -DisplayName "ICTechnology Portal mail"
   New-ManagementScope -Name "Portal mailbox only" -RecipientRestrictionFilter "PrimarySmtpAddress -eq 'portal@ictechnology.com.au'"
   New-ManagementRoleAssignment -App <client-id> -Role "Application Mail.Send" -CustomResourceScope "Portal mailbox only"
   ```

   Check it (this can take up to a couple of hours to apply):

   ```powershell
   Test-ServicePrincipalAuthorization -Identity <client-id> -Resource portal@ictechnology.com.au   # InScope: True
   Test-ServicePrincipalAuthorization -Identity <client-id> -Resource helpdesk@ictechnology.com.au  # InScope: False
   ```
4. **Netlify.** Set `MAIL_TRANSPORT=graph`, `MAIL_FROM`, and the three `GRAPH_*` values
   (see the table above), then redeploy.
5. **Test.** Sign in to the portal with your own address. If no code arrives, the function
   log has `mail.sign_in_failed` with a code:

   | Code | Usually means |
   |---|---|
   | `graph_token_400` / `graph_token_401` | wrong tenant ID, client ID or secret, or the secret has expired |
   | `graph_send_403` | step 3 is missing or not applied yet, or `MAIL_FROM` is not the scoped mailbox |
   | `graph_send_404` | `MAIL_FROM` is not a mailbox in the tenant |
   | `graph_send_429` | Microsoft is throttling; it clears by itself |

**Client secret expiry.** Put a reminder a month before the secret expires. To rotate: add a
new secret to the app, put its value in `GRAPH_CLIENT_SECRET`, redeploy, sign in to check,
then delete the old secret. If it lapses, sign-in codes stop: nobody outside a current session
can sign in, and new requests show **Not sent yet** until mail works again.

Mail comes from ICTechnology's own domain, so the existing SPF, DKIM and DMARC records for
ictechnology.com.au already cover it. Copies are not kept in the mailbox's Sent Items: the
portal keeps its own record of every request and whether its email went.

## Looking people up through CIPP

On a leaver or access-change request, staff see what the person has in Microsoft 365:
licences, groups and admin roles, Intune devices, OneDrive use, manager and last sign-in. The
portal reads this through ICTechnology's CIPP, which already reaches every client tenant, so
nothing is set up per client. It only ever reads (Microsoft Graph GET requests inside one CIPP
`ListGraphBulkRequest`), and only staff see the result. It is never in the helpdesk email,
because that email is copied to the client who raised the request.

1. In CIPP: **Integrations → CIPP-API → Add API client**. Give it a role that can read users,
   groups and devices, and nothing more. If CIPP offers an IP allow list, leave it open for the
   portal (Netlify Functions have no fixed address). Copy the Application ID, the secret and
   the **API Scope**.
2. In Netlify (Functions scope): `LOOKUP_SOURCE=cipp`, `CIPP_URL` (your CIPP address, no
   `/api`), `CIPP_TENANT_ID` (ICTechnology's tenant), `CIPP_CLIENT_ID`, `CIPP_CLIENT_SECRET` and,
   if the scope CIPP shows is not `api://<client ID>/.default`, `CIPP_SCOPE`. Redeploy.
3. Check it: raise a test leaver for a real account at one client, open it as staff, and the
   **in Microsoft 365** card fills in. If it says "not found", set that company's **Microsoft
   365 tenant** (company page → How this company is set up) to the tenant's default domain.

CIPP documents its authentication and `ListGraphBulkRequest`, but not the exact reply. The
portal accepts the usual shapes (a list of `{id, status, body}`, bare or inside `Results`).
When you first connect, compare with your instance's `/openapi.json`; if the card says CIPP
"answered in a form the portal does not understand", `readBulk()` in
`netlify/gateway/cipp.ts` is the one place to adjust.

Sign-in activity needs Entra ID P1 in the client's tenant. Without it, "Last sign-in" shows
a dash and the card says it could not be read.

## Day to day

- **New client:** Companies → Add a company. Its people can sign in straight away.
- **Licences bought or cancelled:** open the company → Licences → Edit, and change the total.
  If the in-use count has drifted from reality, correct it there too. Every change is listed
  under Licence history with who made it.
- **Someone should no longer have access:** a person's access follows their email domain, so
  disable their mailbox as usual; they can no longer receive codes. To cut off a whole
  company, remove its domains: everyone on them is signed out immediately.
- **A new client's runbook:** on the company page, fill in **How this company is set up**,
  record its **Backups** (product, what it covers, everyone or only some people, and how to
  handle leavers and new starters), and adjust its **Onboarding and offboarding steps** if
  the defaults do not fit. New backup products (for example Datto) are added on the Companies
  page or straight from the backup dialog.
- **Someone is backed up differently, or has something unusual:** company page → **People** →
  add notes on them. Their next request shows the notes and the right backup steps.
- **Working a request:** open it from the helpdesk email's link. Tick off **How to complete
  it** as you go; each tick records who and when. A leaver is looked up in Microsoft 365 the
  first time staff open the request, before anything is changed; choose **Look up again** to
  refresh it.
- **A request says "Not sent yet":** the email to the helpdesk failed (the request and seat
  changes are saved). Anyone at that company, or ICTechnology, can open it and choose
  **Send to the helpdesk again** once mail is working.

## Limits built in

- Sign-in codes: 6 digits, valid 10 minutes, newest only, 5 wrong tries, at most 5 codes per
  address and 30 per client address in any 15 minutes.
- Sessions: 12 hours at most, ended after 2 hours without use.
- Request bodies: 256 KB.
- `PORTAL_SECRET` protects sign-in codes and request-forgery tokens. Changing it makes codes
  already sent stop working, and open pages need a reload before they can save; nothing
  stored is lost.
