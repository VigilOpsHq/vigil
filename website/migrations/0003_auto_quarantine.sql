-- Auto-quarantine (the agent stops a broken-into container on its own). NULL until someone
-- changes it on the dashboard or on the server; the agent's .env default applies until then.
-- The most recent change wins between dashboard and server, by auto_quarantine_at.
ALTER TABLE servers ADD COLUMN auto_quarantine INTEGER;
ALTER TABLE servers ADD COLUMN auto_quarantine_at TEXT;
