# Running the portal

## What it needs

- **Netlify** for the site and the single `/api/*` function.
- **A Postgres database.** Supabase works well; only the database is used.
- **IC Technology's Microsoft 365** to send email, through Microsoft Graph (no password, no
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
send **only** as that mailbox, so a leaked secret cannot send as anyone else at IC Technology.
You need an Exchange administrator and an Entra (Azure AD) administrator, or one person with both.

1. **Shared mailbox.** Exchange admin center → Recipients → Mailboxes → **Add a shared
   mailbox**: display name `IC Technology Portal`, address `portal@ictechnology.com.au`.
   Recipients see that display name. A shared mailbox needs no licence. Optionally hide it
   from the address list.
2. **App registration.** Entra admin center → App registrations → **New registration**:
   name `IC Technology Portal mail`, *Accounts in this organizational directory only*, no
   redirect URI. From its Overview copy the **Application (client) ID** and the
   **Directory (tenant) ID**. Under Certificates & secrets → **New client secret** (24 months),
   and copy its **Value** straight into Netlify; it is shown only once.

   **Do not** add the Graph `Mail.Send` *application* permission under API permissions.
   That grant would cover every mailbox in the tenant; step 3 grants it for this mailbox only.
3. **Let the app send as that mailbox only**, in Exchange Online PowerShell
   (`Install-Module ExchangeOnlineManagement`, then `Connect-ExchangeOnline`). The object ID is
   the app's **Enterprise applications** entry (not the App registration's object ID):

   ```powershell
   New-ServicePrincipal -AppId <client-id> -ObjectId <enterprise-app-object-id> -DisplayName "IC Technology Portal mail"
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

Mail comes from IC Technology's own domain, so the existing SPF, DKIM and DMARC records for
ictechnology.com.au already cover it. Copies are not kept in the mailbox's Sent Items: the
portal keeps its own record of every request and whether its email went.

## Day to day

- **New client:** Companies → Add a company. Its people can sign in straight away.
- **Licences bought or cancelled:** open the company → Licences → Edit, and change the total.
  If the in-use count has drifted from reality, correct it there too. Every change is listed
  under Licence history with who made it.
- **Someone should no longer have access:** a person's access follows their email domain, so
  disable their mailbox as usual; they can no longer receive codes. To cut off a whole
  company, remove its domains: everyone on them is signed out immediately.
- **A request says "Not sent yet":** the email to the helpdesk failed (the request and seat
  changes are saved). Anyone at that company, or IC Technology, can open it and choose
  **Send to the helpdesk again** once mail is working.

## Limits built in

- Sign-in codes: 6 digits, valid 10 minutes, newest only, 5 wrong tries, at most 5 codes per
  address and 30 per client address in any 15 minutes.
- Sessions: 12 hours at most, ended after 2 hours without use.
- Request bodies: 256 KB.
- `PORTAL_SECRET` protects sign-in codes and request-forgery tokens. Changing it makes codes
  already sent stop working, and open pages need a reload before they can save; nothing
  stored is lost.
