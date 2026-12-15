-- Each client company can have its own logo, shown to its people in the portal.
-- Raster images only (an SVG can carry script), at most 150 KB.

alter table portal.companies
  add column logo bytea,
  add column logo_type text,
  add column logo_updated_at timestamptz,
  add constraint companies_logo_type check (logo_type in ('image/png', 'image/jpeg', 'image/webp')),
  add constraint companies_logo_size check (logo is null or octet_length(logo) between 1 and 153600),
  add constraint companies_logo_complete check ((logo is null) = (logo_type is null) and (logo is null) = (logo_updated_at is null));
