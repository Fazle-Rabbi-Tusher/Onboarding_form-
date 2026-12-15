-- Test companies for LOCAL development and tests only. Never loaded anywhere else.
-- Anyone @acacia.example, @banksia.example or @binah.com.au can sign in locally; codes
-- arrive in the local mail catcher (http://127.0.0.1:54324), never in a real inbox.
-- Binah's licence counts are placeholders for testing, not its real numbers.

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
