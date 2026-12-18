# Phase 0 hosted validation Worker (Issue #23)

Throwaway, isolated Worker. No D1, no secrets, no routes beyond workers.dev. It checks that Apple's App Store Server Library (4.0.0) and `node-app-attest` (2.2.0) verify signed data inside hosted Workers, including Apple OCSP, and lets us read CPU time per invocation.

```sh
npm ci
npx wrangler deploy                 # owner-approved Dec 18, 2026; delete afterwards
URL=https://nextseason-phase0-validation.<subdomain>.workers.dev
for i in $(seq 1 20); do curl -s "$URL/?suite=storekit" >/dev/null; curl -s "$URL/?suite=attest" >/dev/null; curl -s "$URL/?suite=ocsp" >/dev/null; done
curl -s "$URL/" ; curl -s "$URL/?suite=ocsp"
npx wrangler delete nextseason-phase0-validation
```

Suites: `storekit` (9 checks), `attest` (5 checks), `ocsp` (real Apple chain with online revocation checks), default (all except OCSP).
The library is imported lazily inside the handler because `jsrsasign` calls `crypto.getRandomValues` at module load, which workerd forbids in global scope.
Fixtures: Apple test resources from apple/app-store-server-library-node (MIT) and App Attest fixtures published with node-app-attest (MIT).
