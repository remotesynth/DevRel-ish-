# ADR-0002: Connect existing Atmosphere Groups

- Status: Experimental onboarding
- Date: 2026-12-06

## Context

DevRelish groups use a dedicated public publisher account, local organizer permissions, and custom group and membership lexicons. Atmosphere Groups supplies a group DID, a shared profile, host-enforced roles, and two-sided membership. It requires a group host that implements the Groups policy. A PDS that supports Spaces alone cannot provide this model.

## Proposed decision

Start with an experimental connection to an existing Atmosphere Group. Resolve the group DID and show its public profile and join policy. Require explicit group-host OAuth approval for publication. The app should verify the returned group DID, the approving member, and the granted event scope before enabling writes.

Use the group DID for portable identity and its public repository for `community.lexicon.calendar.event`. Preserve DevRelish slugs, categories, location filters, and site moderation in the app. Use the public group declaration as the candidate stable reference for claims on events authored elsewhere. Verify that reference in the AppView before retiring the custom group and membership records.

Continue using the connected publisher workflow for groups on ordinary PDSes. An existing compatible host lets DevRelish test onboarding without taking on group-host operations. A DevRelish-operated host would add identity recovery, backups, uptime, and provisioning responsibilities. Creating groups inside DevRelish can follow once a suitable host and provisioning path are established.

## Pilot results

Run `bash scripts/pilot-atmosphere-groups.sh` with Docker and Git. The runner builds its test image and then starts a reference PDS, PLC directory, and group host in a container with networking disabled. Test accounts and records exist only in that container. The fixture supplies consent through the reference servers' test flows. The publication checks use DevRelish's calendar record builder and its repository upsert helper.

- The local group resolved by DID. An anonymous Spaces reader could read the public profile and join policy. The members Space required authorization.
- A second account joined and confirmed from its own PDS. The approved group session could read the confirmation. A regular member's grant could not publish for the group.
- An organizer wrote a calendar event under the group DID. An unauthenticated repo read returned the same URI and CID.
- The incoming organizer promoted to admin could remove the previous organizer. The previous grant stopped writing, and a fresh OAuth client refreshed the incoming organizer's grant and updated the same event URI.
- A separate read-only check resolved Grain's public Film Photography group and read its profile and open join policy through the Spaces SDK.

## Experimental onboarding

Organizers can link an existing group from the dashboard. The group host issues a delegated grant with scopes limited to public calendar events and DevRelish event metadata. The callback checks the browser session, group DID, approving member DID, and both publication scopes before storing credentials. The outbox uses the encrypted delegated session, and reconnecting makes failed jobs due again without changing the group DID or event URI.

The host remains responsible for provisioning, group profile, membership, and authorization. The public DevRelish listing remains editable locally. An existing dedicated publisher can continue using its legacy group record.

The isolated reference-host test exercised the dashboard and callback, verified that the scheduled Netlify handler published an existing event and its metadata, and checked organizer handoff. After the host revoked the first grant, the app kept an edit queued. The incoming organizer reconnected, and the worker refreshed the replacement grant and updated the original event URI.

## Remaining integration checks

- Run browser consent against a hosted group using the deployed OAuth metadata document.
- Verify that event claims pointing to the public group declaration work with the external AppView before removing any legacy record support.

[Atmosphere Groups spec](https://www.atmospheregroups.org/spec/) · [Reference group host and test harness](https://github.com/bluesky-social/group-host) · [Grain groups](https://grain.social/groups)
