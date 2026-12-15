# Revision 3: additions and decisions on top of the master prompt

The master prompt (Revision 2, 14 December 2026) is implemented as written unless listed
under "Deliberate differences". This page records what was added and why.

## How "sign in with your company email" works here
1. A person signs in with their work email and a one-time code, then an authenticator app code.
2. The email **domain routes** them to their company, and the company's own forms, software
   list, branding and approvers are shown.
3. The domain alone never grants access. Someone must have been invited by their company
   administrator or IC Technology, and their first authenticator must be confirmed by a
   second person. A stranger with an address on a client's domain sees nothing, and the
   sign-in screens answer identically for known and unknown addresses.

## Ideas added
| | Idea | Why |
|---|------|-----|
| A | Domain routing plus invitation gate (above) | Convenience of "company email" without auto-enrolment by suffix |
| B | Position profiles in forms ("Site Engineer", "Accounts") that pre-fill the usual software and access | Faster, more consistent onboarding per company |
| C | Starter form templates cloned per company, then edited in a safe builder | Twenty-plus companies with separate requirements, no code change per client |
| D | Cut-over plan from the current public form (below) | The current form is public and submits by email |
| E | Tamper-evident audit trail (hash chain) with a "verify" button | Evidence that records were not altered |
| F | A leaver who is also a portal user loses portal access at their cutoff automatically | Closes an easy-to-miss gap |
| G | Self-benefit guards: nobody approves their own request, invitation, role change or authenticator | Two-person control everywhere it matters |
| H | Phased rollout: IC Technology internal, then two pilot clients, then the rest | Limits blast radius |
| I | Passkeys as a future second factor | Phishing resistance; authenticator app codes ship first |
| J | Cost guardrails: free database tiers pause when idle, so production must use a paid tier | Urgent offboarding must not depend on an unreviewed free tier |

## What the current site does, and what changes
The current form (`onbording-form-ict.netlify.app`) was reviewed on 15 December 2026.
- It is open to anyone with the link, asks for a service ticket number as its only check,
  keeps a draft in the browser for 24 hours and submits by opening the person's mail app.
- The new portal keeps its look (charcoal side rail, orange accent, guided numbered steps,
  review-then-submit) and its fields, and replaces the rest: sign-in is required, nothing is
  stored in the browser, requests are saved on the server with a reference such as
  `ICT-0042`, approved by a second person, and routed to the helpdesk with delivery tracking.
- Fields carried over into the starter forms: preferred name, employment type, office and
  mobile phone, address, reporting manager and manager email, business unit, distribution
  groups, shared mailboxes, SharePoint and Teams permissions, other licences, software,
  delivery address and required-by date, extra hardware; for leavers: last working day,
  access cutoff time, mail forwarding, equipment to return, other access to revoke, comments.

## Deliberate differences from the master prompt
- **Colours.** The prompt asked for navy, white and blue; the owner later asked for the
  current site's design, so charcoal and orange are used. Orange buttons carry dark text so
  contrast still meets WCAG AA.
- Data access goes through checked database functions; application roles have no direct
  table access at all (stricter than row-level policies alone, which are also in place).
- A request cannot be edited once work has started; it is cancelled and re-raised.
- Request references are per company (`ACA-0042`).
- Form answers are validated in the database, not only in the browser.
- Helpdesk tickets carry the minimum: a reference and a link, not HR detail.
- The high-privilege service key is used only to create an invited person's sign-in
  identity, remove a rejected authenticator and move scanned files.
- No inbound helpdesk callbacks in version one.
- A company cannot be activated until its setup checklist is complete.
- IC Technology operator accounts need two people; the very first is created from the
  database console only.
- Exports are a single action that creates and returns the file (no state-changing GET).
- A requester names a leaver by employee number or work email; the portal never confirms
  whether that person exists.
