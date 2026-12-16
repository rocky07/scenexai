-- Temporary passwords: admins set a temporary password, and the customer must choose a new one at first login.
-- Safe to run more than once.
BEGIN;

ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password boolean NOT NULL DEFAULT false;

COMMIT;
