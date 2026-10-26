-- Privacy Policy and Terms are content managed by platform operators, not code.
-- Body is plain text: "## Heading" lines and blank-line separated paragraphs (rendered by React, never as HTML).
CREATE TABLE legal_pages (
  slug        text PRIMARY KEY CHECK (slug IN ('privacy', 'terms')),
  title       text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  body        text NOT NULL CHECK (length(body) <= 50000),
  updated_by  uuid REFERENCES operators(id) ON DELETE SET NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

INSERT INTO legal_pages(slug, title, body) VALUES
('privacy', 'Privacy Policy', $body$## What we collect
Account details (name, email), the renewal, payment-record and notification data you enter, and device tokens you register for push notifications. We never store card numbers or bank credentials.

## How we use it
To provide the service: showing your renewals, sending the reminders you configure, and securing your account.

## Isolation
Each workspace is isolated. Platform operators see account metadata and aggregate statistics, not the contents of your renewals.

## Retention and deletion
Deleting a company archives it and stops notifications. Payment and audit history is retained for the period required by law and then purged. You can deactivate your account at any time.$body$),
('terms', 'Terms and Conditions', $body$## Use of the service
You are responsible for the accuracy of the data you enter and for keeping your credentials confidential.

## Reminders
Reminders are provided as a convenience. Delivery depends on third-party email and push providers and is not guaranteed; always keep independent records of critical deadlines.

## Payments
The service records payments you made elsewhere. It does not process payments.

## Availability and liability
The service is provided as is, to the extent permitted by law.$body$);
