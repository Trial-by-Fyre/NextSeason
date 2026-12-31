-- NextSeason V2 main database, #25 device validation (Dec 22). Additive only.
-- Devices before iOS 27 send no App Attest authenticator extensions. When on,
-- they register on the narrower legacy check (AAGUID environment, no category);
-- see src/identity/attest.ts. A journaled owner config_set changes it, so a
-- disable is replayed after a restore. It gates new registrations and
-- upgrades only, never existing credentials.
INSERT INTO config (key, value) VALUES ('legacy_attestation_enabled', '1');
