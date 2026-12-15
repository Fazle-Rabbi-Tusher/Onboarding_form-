# Running the portal

## What it needs

- **Netlify** for the site and the single `/api/*` function.
- **A Postgres database.** Supabase works well; only the database is used.
- **An SMTP mail service** that can send as an `@ictechnology.com.au` address (for example
  Microsoft 365 SMTP AUTH, or a transactional provider with SPF and DKIM set up for the
  domain). It sends two kinds of email: sign-in codes, and requests to the helpdesk.

## First deployment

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
   | `SMTP_URL` | `smtp://` + mailbox user + `:` + password + `@smtp.office365.com:587` (URL-encode special characters) |
   | `MAIL_FROM` | `IC Technology Portal <portal@ictechnology.com.au>` |
   | `HELPDESK_EMAIL` | optional, default `helpdesk@ictechnology.com.au` |
   | `STAFF_DOMAINS` | optional, default `ictechnology.com.au` |

   Outside local mode the database connection uses TLS and the mail connection requires TLS.
4. **Deploy.** `netlify.toml` builds with `npm ci && npm run build` and sets the security headers.
5. **First company.** Sign in with your `@ictechnology.com.au` address, choose
   **Add a company**, enter its name and email domains, then add its licences with their
   totals and how many are in use.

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
