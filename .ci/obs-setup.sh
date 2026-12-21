#!/usr/bin/env bash
# Copyright (C) 2026 Huawei Technologies Co., Ltd
# SPDX-License-Identifier: Apache-2.0

# Creates the OBS bucket the release pipelines archive to, and prints the
# repository settings .github/workflows/publish-obs.yml reads. Run it once,
# from a machine that has obsutil on PATH:
#
#   OBS_ACCESS_KEY_ID=... OBS_SECRET_ACCESS_KEY=... .ci/obs-setup.sh [bucket] [region]
#
# The defaults are sciencediscovery-releases and cn-north-4. The bucket is
# standard storage; the probe object is uploaded with the same public-read
# ACL the archive writes, because that is what makes a release-note link
# download without a key. Nothing else in the account is touched, and the one
# probe object the script writes is removed again, including on failure.

set -euo pipefail

bucket="${1:-sciencediscovery-releases}"
region="${2:-cn-north-4}"
endpoint="obs.${region}.myhuaweicloud.com"
probe="_obs-setup-probe.txt"

if ! command -v obsutil >/dev/null 2>&1; then
  echo "obsutil is not on PATH; install it from https://support.huaweicloud.com/utiltr-obs/" >&2
  exit 1
fi
if [ -z "${OBS_ACCESS_KEY_ID:-}" ] || [ -z "${OBS_SECRET_ACCESS_KEY:-}" ]; then
  echo "OBS_ACCESS_KEY_ID and OBS_SECRET_ACCESS_KEY must be set" >&2
  exit 1
fi
auth=(-i="$OBS_ACCESS_KEY_ID" -k="$OBS_SECRET_ACCESS_KEY" -e="$endpoint")
if [[ "$bucket" == *.* ]]; then
  base="https://${endpoint}/${bucket}"
else
  base="https://${bucket}.${endpoint}"
fi

if obsutil stat "obs://${bucket}" "${auth[@]}" >/dev/null 2>&1; then
  echo "bucket ${bucket} already exists"
else
  echo "creating obs://${bucket} in ${region}, public-read, standard storage"
  obsutil mb "obs://${bucket}" -acl=public-read -location="$region" -sc=standard "${auth[@]}"
fi

# A bucket that answers the account is not yet a bucket the release notes can
# link to: write one object and read it back the way a reader would.
cleanup() {
  obsutil rm "obs://${bucket}/${probe}" -f "${auth[@]}" >/dev/null 2>&1 || true
  rm -f "/tmp/${probe}"
}
trap cleanup EXIT
printf 'obs setup probe\n' > "/tmp/${probe}"
obsutil cp "/tmp/${probe}" "obs://${bucket}/${probe}" -f -acl=public-read "${auth[@]}" >/dev/null
status=$(curl -sS -o /dev/null -w '%{http_code}' -I --max-time 60 "${base}/${probe}" || true)
if [ "$status" != "200" ]; then
  echo "${base}/${probe} answered HTTP ${status:-none} to an anonymous reader" >&2
  echo "check that the probe object carries a public-read ACL (the upload passes -acl=public-read), that no bucket policy refuses anonymous GetObject, and that public-access blocking is off for the bucket and the account" >&2
  exit 1
fi
echo "anonymous readers can download from ${base}/"

cat <<SETTINGS

Repository settings for .github/workflows/publish-obs.yml

  Variables
    OBS_BUCKET    ${bucket}
    OBS_ENDPOINT  ${endpoint}

  Secrets
    OBS_ACCESS_KEY_ID      the key this script ran with, or one with narrower rights
    OBS_SECRET_ACCESS_KEY
    GITCODE_TOKEN          already used by publish-gitcode.yml

The key needs to write and read the root object ${bucket}/release.yaml as well
as objects under ${bucket}/daily/ and ${bucket}/release/; an account-wide
administrator key works but is not needed.
SETTINGS
