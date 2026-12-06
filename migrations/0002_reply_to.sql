-- Human-approved replies in Conversations are sent as a reply to the inbound message.
ALTER TABLE messages ADD COLUMN reply_to_zoho_id TEXT NOT NULL DEFAULT '';
