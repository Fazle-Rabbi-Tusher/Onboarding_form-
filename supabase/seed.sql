-- Test companies for LOCAL development and tests only. Never loaded anywhere else.
-- Anyone @acacia.example, @banksia.example or @binah.com.au can sign in locally; codes
-- arrive in the local mail catcher (http://127.0.0.1:54324), never in a real inbox.
-- Binah's licence counts are placeholders for testing, not its real numbers.
-- Acacia also has a sample staff runbook (setup notes, backups, people, steps) at the end.

insert into portal.companies (id, name) values
  ('a0000000-0000-4000-8000-000000000001', 'Acacia Architects'),
  ('b0000000-0000-4000-8000-000000000002', 'Banksia Builders'),
  ('c0000000-0000-4000-8000-000000000003', 'Binah');

insert into portal.company_domains (domain, company_id) values
  ('acacia.example', 'a0000000-0000-4000-8000-000000000001'),
  ('banksia.example', 'b0000000-0000-4000-8000-000000000002'),
  ('binah.com.au', 'c0000000-0000-4000-8000-000000000003');

insert into portal.licences (company_id, name, total, used) values
  ('a0000000-0000-4000-8000-000000000001', 'Microsoft 365 Business Premium', 25, 20),
  ('a0000000-0000-4000-8000-000000000001', 'Adobe Acrobat Pro', 5, 5),
  ('a0000000-0000-4000-8000-000000000001', 'Bluebeam Complete', 10, 2),
  ('a0000000-0000-4000-8000-000000000001', 'Autodesk AEC Collection', 6, 4),
  ('b0000000-0000-4000-8000-000000000002', 'Microsoft 365 Business Standard', 15, 12),
  ('b0000000-0000-4000-8000-000000000002', 'Procore', 8, 8),
  ('c0000000-0000-4000-8000-000000000003', 'Microsoft 365 Business Premium', 20, 15),
  ('c0000000-0000-4000-8000-000000000003', 'Adobe Acrobat Pro', 5, 3);

-- A worked example of the staff runbook, on Acacia: setup notes, Acronis for only some people,
-- notes on one person, and its own leaver steps.
update portal.companies
   set setup_notes = E'Cloud only: Entra ID joined Windows laptops, managed in Intune.\nNaming: first.last@acacia.example\nKey apps: Autodesk AEC (named-user licences), Bluebeam, Xero.\nPlotter: HP DesignJet in the studio, deployed by Intune.\nNew accounts approved by the practice manager.'
 where id = 'a0000000-0000-4000-8000-000000000001';

insert into portal.company_backups (company_id, product_id, covers, all_users, notes)
select 'a0000000-0000-4000-8000-000000000001', id, array['mailbox', 'onedrive', 'sharepoint'], false,
       'Directors and project leads only. Keep a leaver''s backup 12 months, then remove the seat in the Acronis console.'
  from portal.backup_products where name = 'Acronis Cyber Protect';

insert into portal.people (id, company_id, email, notes, updated_by) values
  ('d0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000001', 'sam.patel@acacia.example',
   E'Project lead. Holds the Autodesk admin login: move it to the practice manager before removing access.\nBYOD iPhone enrolled in Intune (retire, do not wipe).', 'tech@ictechnology.com.au');
insert into portal.person_backups (person_id, product_id)
select 'd0000000-0000-4000-8000-000000000001', id from portal.backup_products where name = 'Acronis Cyber Protect';

insert into portal.checklists (company_id, kind, steps, updated_by) values
  ('a0000000-0000-4000-8000-000000000001', 'offboard', '[
    "Confirm the cutoff time with {requestedBy}",
    "Block sign-in for {email} and sign out all sessions",
    "Move any Autodesk admin roles to the practice manager",
    "Convert the mailbox to shared and give access as requested",
    "Move OneDrive project files into the project SharePoint site",
    "Remove from groups and Teams; release the Autodesk named-user licence",
    "Remove Microsoft 365 licences",
    "Retire BYOD phones and wipe company laptops in Intune",
    "Update IT Glue and reply to the ticket"
  ]'::jsonb, 'tech@ictechnology.com.au');
