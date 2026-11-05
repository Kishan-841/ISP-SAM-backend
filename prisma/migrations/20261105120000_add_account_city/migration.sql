-- The CRM now sends the customer's city alongside the address on
-- customer.activated. Address is a free-form textarea by design, so city gets
-- its own column rather than being buried in that text — otherwise an
-- operator editing the address silently loses it, and it can never be
-- filtered or grouped on.
ALTER TABLE "accounts"
  ADD COLUMN IF NOT EXISTS "city" text;
