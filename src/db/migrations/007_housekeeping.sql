-- Lets the cleanup find old events without scanning the whole table
CREATE INDEX IF NOT EXISTS idx_webhook_events_created ON webhook_events (created_at);