# Customer approval for paid continuation

An approved customer can review a signed order and open Stripe Checkout once. A demo, pilot request, setup submission or pilot expiration cannot enroll a customer, bill them or route calls. The operator verifies onboarding and the agreement outside the website. A private link is a bearer credential. Possession alone does not identify the person holding it.

## Before releasing an offer

1. Start in Stripe test mode. Follow [billing activation](../LIVE_BILLING_ACTIVATION.md) for a separate live readiness review. Leave live billing disarmed until its existing checks and owner approvals are complete.
2. Keep the interface off unless explicitly needed. It requires `BOOKEDRADAR_SELF_SERVICE_CHECKOUT=true` alongside existing billing settings. Disabled or disarmed billing exposes no customer checkout. Use an HTTPS `BILLING_PUBLIC_BASE_URL` on the same origin as the platform. The Stripe key needs the existing billing permissions plus access to list Checkout sessions.
3. Confirm the customer is qualified, has completed onboarding and testing and has separately agreed in writing to the scope, recurring USD price, any additional costs and starting at checkout. Keep the signed document in the existing private records. Use only a non-sensitive reference in the application.
4. Verify the tenant's business name and service profile. Use the existing authenticated enrollment process for an approved account if needed. Only a matching account in `onboarding` with a package price, no prior subscription and no checkout qualifies. The generic legacy test price cannot be used.

## Issue one link

Only the operator's trusted client may call `POST /api/v1/billing/accounts/:tenantId/continuation`. Use its existing billing admin bearer authentication and JSON. Keep all admin credentials off the public website. This fictional order illustrates the request shape.

```json
{
  "business": "Sample Air & Heat",
  "agreementRef": "ORDER-111",
  "monthlyUsd": 179,
  "setupFeeUsd": 0,
  "onboardingVerified": true,
  "writtenAgreementAccepted": true,
  "startOnCheckoutApproved": true
}
```

The business must match the tenant record. The monthly amount must match the enrolled package and the current catalog. A setup amount must be zero or the selected package's exact setup fee. A nonzero fee is disclosed separately under the signed order. This Checkout collects only the monthly subscription. No separate charge, device activation or call forwarding occurs here.

Review the returned `offer` and explicitly confirm the billing mode before sharing the returned `url` privately with the approved representative through a verified channel. The system sends no email. The URL includes a random value in the fragment after `/dashboard/continue.html#offer=`. It expires in 48 hours. The billing store keeps a digest of that value. Never put private links in CRM notes, trackers, public pages, logs or analytics. Disable link rewriting for any authorized handoff.

## Customer action and proof of payment

The same-origin page submits the token as JSON to `POST /api/v1/public/continuation/review` and displays the business, agreement reference, package, recurring USD amount, separate setup fee, mode and expiration. A successful review never starts a payment.

After the customer chooses ACH or card and explicitly accepts the paid terms, the page posts only `token`, boolean `accepted` and `method` (`ach` or `card`) to `/api/v1/public/continuation/checkout`. The server reserves the approval in durable billing state before calling Stripe. The session must be open, in the correct mode, for the right Stripe customer, exact USD total and chosen payment method. The browser may navigate only to the approved Stripe Checkout origin. Card data, bank information and ACH authorization stay with Stripe.

A redirect or return page is insufficient proof of payment. Check the existing authenticated billing account and signed webhook history. Confirm the matching subscription, paid invoice and expected USD amount. Bank payments can remain pending. Service activation still requires a separate operational decision.

## Revoke or reconcile

- For an unaccepted, expired, lost or incorrectly addressed link, use the authenticated `POST /api/v1/billing/accounts/:tenantId/continuation/revoke` with an empty JSON object before issuing any replacement. Old links stop working.
- After acceptance, never retry a charge or assume a failed redirect means no session exists. Inspect Stripe, the billing account, sessions, payments and subscriptions. Leave pending or completed payments alone. The ordinary admin checkout path stays locked during a pending offer.
- For a confirmed unsuccessful attempt, wait at least five minutes from acceptance. Only after manual reconciliation, an operator may use the same revocation endpoint with `{"providerReconciled":true}`. The server requires no open Checkout sessions and no subscriptions. A known hosted session must also be expired. It never cancels a subscription or expires a hosted session. Require fresh approval for any replacement offer. Escalate conflicting records for manual billing review.

## Local verification

Run `node --test test/billing.test.js test/self-service-billing.test.js`. These use temporary records, loopback HTTP and fake Stripe responses. Repeat the hosted approval, cancellation, delayed ACH, paid invoice, replay and portal checks in an authorized Stripe sandbox before enabling live use.
