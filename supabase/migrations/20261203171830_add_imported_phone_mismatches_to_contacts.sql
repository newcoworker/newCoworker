-- Contact import phone mismatches.
--
-- CSV / bulk imports that match an existing contact by email but carry a
-- different real phone must NOT fold the imported number in as an alias
-- (an alias is a number the business may text). The imported number is
-- recorded here, on the established contact, for the owner to review.
-- The column is never a send target: no flow or campaign reads it.
alter table public.contacts
  add column imported_phone_mismatches text[] not null default '{}';
