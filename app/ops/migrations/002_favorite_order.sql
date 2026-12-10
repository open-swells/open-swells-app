-- Schema version 2: persist custom ordering across saved buoys and beaches.
-- NULL position means the user has not set a custom order yet (defaults to
-- buoys then beaches, ordered by created_at).
BEGIN;
ALTER TABLE user_buoys ADD COLUMN position INTEGER;
ALTER TABLE user_spots ADD COLUMN position INTEGER;
PRAGMA user_version = 2;
COMMIT;
