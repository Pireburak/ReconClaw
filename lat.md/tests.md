# Verification and Test Specifications

ReconClaw maintains an extensive automated test suite covering network probes, intelligence heuristics, authentication, and continuous monitoring.

The verification framework uses `pytest` across Python unit, integration, and mock socket scenarios, validating determinism and security barriers.

## Scanner and engine tests

Core network scanning and target parsing routines are verified against local socket servers.

Test suite [[tests/test_engine.py]] validates target normalization, port boundary conditions, risk level categorizations, banner grabbing mechanics, and vulnerability signature detection.

### Target normalization and validation

Input parsing ensures robust hostname and IP address sanitization across malformed strings.

Tests verify that URL protocols, port suffixes, path query segments, and whitespace are cleanly stripped, while malformed hostnames or cross-site scripting attempts are rejected.

### Risk analyzer scoring

Deterministic score generation ensures reproducible risk calculation across port combinations.

Verifies that composite scores accurately aggregate individual service weights, detect banner-based CVE signatures, and generate corresponding technical recommendations.

## Threat intelligence and compliance tests

Threat intelligence mapping algorithms are verified for strict deterministic repeatability.

Test suite [[tests/test_intel.py]] exercises ATT&CK technique extraction, cyber kill chain construction, five-category security scorecards, and ISO 27001/KVKK compliance mappings.

### ATT and CK kill chain verification

Adversary mapping tests verify that open ports link to valid ATT&CK techniques and tactics.

The test asserts that identified techniques are ordered according to the MITRE Enterprise matrix progression, starting from Reconnaissance (`TA0043`) through Impact (`TA0040`).

### Security scorecard and grade ceiling tests

Grading tests ensure that critical vulnerabilities impose hard ceilings on composite ratings.

Verifies that unpatched CVEs or exposed database ports prevent targets from receiving grades higher than D or C regardless of other category strengths.

## Continuous monitoring and alert tests

Continuous monitoring tests validate automated scheduling loops and delta computation.

Test suite [[tests/test_monitoring.py]] validates recurring task creation, time-based queue dispatching, delta comparison, and webhook notifications across mock network endpoints.

### Delta comparison and alert generation

Difference detection asserts that state variances trigger appropriately categorized alerts.

Validates that newly opened database ports generate critical alerts, risk score changes produce proportionate events, and closed ports generate informational notifications.

## Authentication and security boundary tests

Authentication suites verify session token safety, rate limiting, and access control.

Test suites [[tests/test_auth.py]] and [[tests/test_admin.py]] validate role-based access control (owner, admin, moderator, user), password hashing, session lifecycle, and audit log generation.

### Target ownership verification tests

Ownership tests confirm only proven domains can be scanned.

[[tests/test_email_domain.py]] covers corporate email domain claims and subdomain coverage, rejection of free-mail and public-sector domains, isolation between users, DNS-vs-file subdomain rules and parent-domain TXT lookup.

### Two-factor and organization tests

Bastion tests confirm the second factor and team boundaries cannot be bypassed.

[[tests/test_bastion.py]] covers RFC 6238 vectors, replay rejection, the pending challenge for password and OAuth logins, single-use recovery codes, attempt limits, invite email binding, role-based scanning of shared domains, organization 2FA enforcement and shared scan visibility.

### UDP, batch scan and SIEM tests

Atlas tests run real UDP and syslog sockets on localhost.

[[tests/test_atlas.py]] covers amplification-risk detection against fake DNS, NTP, SSDP and Memcached servers, scorecard and ATT&CK effects of UDP findings, batch scan isolation, RFC 5424 formatting, delivery to a syslog receiver and NDJSON export.

### Bank transfer payment tests

Payment tests prove a bank order never opens a plan on its own.

[[tests/test_bank.py]] covers IBAN checksums, checkout instructions without plan activation, order reuse and the open-order cap, refusal for foreign visitors without a EUR IBAN, owner confirmation, rejection, moderator denial and double-processing.
