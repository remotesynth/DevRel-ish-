#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "$0")/.." && pwd)
scratch=$(mktemp -d /tmp/devrelish-atgrp-pilot.XXXXXXXX)
trap 'rm -rf -- "$scratch"' EXIT

group_host_revision=71a4abbfae8de45af217a2c23f1abb6a46a0fbc5
git init -q "$scratch/upstream"
git -C "$scratch/upstream" fetch -q --depth 1 https://github.com/bluesky-social/group-host.git "$group_host_revision"
git -C "$scratch/upstream" checkout -q --detach FETCH_HEAD

fixture="$scratch/fixture"
mkdir -p "$fixture/harness" "$fixture/scripts" "$fixture/src/lib"
printf '{"type":"module"}\n' > "$fixture/package.json"
cp "$scratch/upstream/.node-version" "$fixture/"
cp "$scratch/upstream/harness/pds.mjs" "$fixture/harness/"
cp -R "$scratch/upstream/lexicons" "$fixture/"
cp "$root/scripts/pilot-atmosphere-groups.mjs" "$fixture/scripts/"
cp "$root/src/lib/"{atproto-records,atproto-repo,atproto-validation,atproto-identity,oauth-scopes,safe-external-url,timezone}.ts "$fixture/src/lib/"
cp -R "$root/lexicons/upstream" "$fixture/lexicons/"
mkdir -p "$fixture/lexicons/tech"
cp -R "$root/lexicons/tech/devrelish" "$fixture/lexicons/tech/"
ln -s /opt/devrelish-pilot/node_modules "$fixture/node_modules"

image=devrelish-atgrp-pilot:group-host-0.14.0
docker build --platform linux/amd64 --tag "$image" - <<'DOCKERFILE'
FROM ghcr.io/bluesky-social/group-host:0.14.0
USER root
RUN apt-get update -qq && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/devrelish-pilot
RUN npm install --no-audit --no-fund \
    @atproto/dev-env@0.8.3 \
    @atproto/common-web@0.5.3 \
    @atproto/lexicon@0.7.4 \
    @atproto/syntax@0.6.4 \
    @atproto/lex-schema@0.4.0 \
    @atproto/lex-space@0.1.0 \
    @atproto/oauth-client-node@0.4.5 \
    @js-temporal/polyfill@0.5.1 \
    tsx@4.23.13
USER node
DOCKERFILE

docker run --rm --platform linux/amd64 --network none \
  --mount "type=bind,src=$fixture,dst=/fixture,readonly" --workdir /fixture \
  "$image" node --import tsx scripts/pilot-atmosphere-groups.mjs
