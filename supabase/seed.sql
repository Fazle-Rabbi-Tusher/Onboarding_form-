-- Fictional companies for LOCAL development and tests only. Never loaded anywhere else.
-- Anyone @acacia.example or @banksia.example can sign in locally; codes arrive in the local
-- mail catcher (http://127.0.0.1:54324), never in a real inbox.

insert into portal.companies (id, name) values
  ('a0000000-0000-4000-8000-000000000001', 'Acacia Architects'),
  ('b0000000-0000-4000-8000-000000000002', 'Banksia Builders');

insert into portal.company_domains (domain, company_id) values
  ('acacia.example', 'a0000000-0000-4000-8000-000000000001'),
  ('banksia.example', 'b0000000-0000-4000-8000-000000000002');

insert into portal.licences (company_id, name, total, used) values
  ('a0000000-0000-4000-8000-000000000001', 'Microsoft 365 Business Premium', 25, 20),
  ('a0000000-0000-4000-8000-000000000001', 'Adobe Acrobat Pro', 5, 5),
  ('a0000000-0000-4000-8000-000000000001', 'Bluebeam Complete', 10, 2),
  ('a0000000-0000-4000-8000-000000000001', 'Autodesk AEC Collection', 6, 4),
  ('b0000000-0000-4000-8000-000000000002', 'Microsoft 365 Business Standard', 15, 12),
  ('b0000000-0000-4000-8000-000000000002', 'Procore', 8, 8);
