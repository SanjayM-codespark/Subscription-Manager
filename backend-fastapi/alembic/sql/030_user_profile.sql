-- Scope 4.3.5: a user's WhatsApp number and the signature added to emails they send.
ALTER TABLE users
  ADD COLUMN whatsapp        text CHECK (length(whatsapp) <= 20),
  ADD COLUMN email_signature text CHECK (length(email_signature) <= 1000);
