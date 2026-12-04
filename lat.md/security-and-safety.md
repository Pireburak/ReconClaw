# Security and Safety Controls

ReconClaw enforces defensive safety controls to prevent unauthorized network scanning, address abuse, and credential compromise.

These boundaries guarantee compliance with legal statutes, protect private corporate networks from SSRF attacks, and maintain non-repudiation across all operations.

## Target authorization and ownership verification

Target verification ensures operators only scan infrastructure they legitimately control.

When verification is enforced, [[core/verify.py#ensure_allowed]] requires domain ownership verification via DNS TXT records or HTTP token files hosted at `/.well-known/reconclaw-verify.txt`. Public test environments like `scanme.nmap.org` are maintained as allowed test targets.

A TXT record may sit on the target or a parent domain ([[core/verify.py#_check_dns]]). Domains verified by DNS or corporate email also cover their subdomains; file verification covers only the exact host.

### Organization workspaces

Company workspaces let a team share verified targets under role-based access.

[[core/orgs.py]] defines owner, security and auditor roles. Only owner and security can scan targets shared with the organization through [[core/verify.py#authorized_rows]]; auditors read teammates' scans of organization domains. Invites bind to one email and require that mailbox to be verified. An owner may require 2FA, which then blocks organization targets for members without it.

### Corporate email domain authorization

A user with a verified corporate email can claim that email's domain as a verified target without DNS changes.

[[core/verify.py#claim_email_domain]] accepts only mailboxes verified by OAuth or emailed code, requires an explicit "authorized for this domain" declaration, and writes a `target_email_claim` audit entry. [[core/verify.py#email_domain_status]] rejects free mail providers (gmail, outlook…) and public-sector, education and military domains (`gov`, `edu`, `mil`, `ac`, `k12`…), which still require DNS proof.

## SSRF and internal network isolation

ReconClaw blocks unauthorized scanning of private subnets and local host loopbacks.

When `ALLOW_PRIVATE_TARGETS` is set to false in `core/config.py`, the scanner checks resolved IP addresses against IPv4 and IPv6 private, loopback, link-local, and multicast ranges, throwing validation errors on internal addresses.

## Rate limiting and quota management

Concurrency and request frequency limits prevent network congestion and denial-of-service conditions.

Per-user scanning quotas are enforced via `core/plans.py` based on active subscription tiers. In addition, global scan rate limits defined in `core/config.py` protect the host machine from excessive socket resource depletion.

## Authentication and credential hardening

User identities, passwords, and API credentials follow strict defensive cryptography standards.

Passwords are hashed with salted scrypt in [[core/auth.py]]. Session and API tokens are stored only as SHA-256 digests.

### Two-factor authentication

Accounts can require an RFC 6238 TOTP code in addition to the first factor.

[[core/totp.py]] verifies codes within one 30-second step of drift and rejects reuse of an accepted step. Password, OAuth and email-code logins all stop at a five-minute pending challenge (`/iki-adim`, five attempts) before a session exists. Ten single-use recovery codes are stored as SHA-256 digests. Enabling, disabling and regenerating require a browser session, never an API token.

### Bank transfer payments

Paid plans can be sold by havale / EFT; a plan opens only after an owner or admin confirms the money arrived.

[[core/bank.py]] validates IBANs (mod-97) from `BANK_*` settings and issues per-order reference codes. Checkout creates a pending `bank` payment and returns IBAN, amount and reference; repeated clicks reuse it and open orders are capped at three. Confirm and reject endpoints accept only pending bank orders and are hidden from moderators.

## Audit logging and compliance accountability

Security-critical operations are written to the `audit_log` table. The code only inserts and reads; nothing enforces append-only.

Function [[core/audit.py#log]] records user authentication attempts, permission changes, target additions, and administrative interventions alongside source IP addresses and timestamps, supporting ISO/IEC 27001 audit requirements.

## Legal compliance and ethical boundaries

Platform use is restricted to authorized vulnerability analysis and educational assessments.

ReconClaw explicitly warns operators regarding Turkish Criminal Code (TCK) Articles 243–245 prohibiting unauthorized computer access. The engine strictly restricts output to defensive remediation guidance.
