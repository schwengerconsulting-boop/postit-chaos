-- Guest settings per board (both off by default: existing boards behave as before).
--   guest_view_only      = guest link is view-only (the server refuses every change)
--   guest_require_email  = a guest must enter an email address before the board opens (format check only, no code)
ALTER TABLE board ADD COLUMN IF NOT EXISTS guest_view_only boolean NOT NULL DEFAULT false;
ALTER TABLE board ADD COLUMN IF NOT EXISTS guest_require_email boolean NOT NULL DEFAULT false;

-- Log for "Viewed by": one row per board and address (lower-cased, trimmed).
CREATE TABLE IF NOT EXISTS board_gast_ansicht (
    board_id text NOT NULL REFERENCES board(id),
    email text NOT NULL,
    first_seen timestamptz NOT NULL DEFAULT now(),
    last_seen timestamptz NOT NULL DEFAULT now(),
    count integer NOT NULL DEFAULT 1,
    PRIMARY KEY (board_id, email)
);
