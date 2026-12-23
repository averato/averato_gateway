# Security

averato_gateway is part of the Averato payment system, which moves real money. Please report security problems
privately. **Do not open a public issue for a vulnerability.**

## How to report

E-mail **contact@averato.com** with "SECURITY" in the subject. Include:
- what is affected (repository, version or commit, component);
- how to reproduce it, and what an attacker could do;
- whether it is already known to anyone else.

## What happens next

- We confirm we received it within **4 working days**.
- We tell you what we found and what we will do within **10 working days**.
- We fix it, release the fix, and then publish an advisory. We credit you if you wish.
- Please give us reasonable time to fix it before you tell anyone else.

## Scope

In scope: the code in this repository and its published releases. Out of scope: the running services of Averato or
its partners. Testing them needs our written permission first, and must not touch other people's accounts or money.

## What we have and have not done

**No external security audit yet.** It is planned before this repository is published; findings and fixes will be listed here. The gateway signs and submits chain transactions for the Ledger; reports about key handling, transaction building and what it accepts from the Ledger are especially welcome.
