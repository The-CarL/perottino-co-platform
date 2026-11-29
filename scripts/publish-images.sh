#!/usr/bin/env bash
# Publish the Lambda and Fargate images from tracked source into one selected target account.
set -euo pipefail

: "${TARGET_ACCOUNT:?Set the intended twelve-digit AWS account ID}"
: "${AWS_REGION:?Set the intended AWS region}"
: "${BOOTSTRAP_STACK:?Set the owning runtime bootstrap stack name}"
[[ "$TARGET_ACCOUNT" =~ ^[0-9]{12}$ ]] || { echo "Invalid target account." >&2; exit 2; }
build_options=()
if [[ -n "${BUILD_CA_FILE:-}" ]]; then
  [[ -r "$BUILD_CA_FILE" ]] || { echo "Build CA certificate is unreadable." >&2; exit 2; }
  build_options+=(--secret "id=build_ca,src=$BUILD_CA_FILE")
fi
export AWS_PAGER=''
account=$(aws sts get-caller-identity --region "$AWS_REGION" --query Account --output text)
[[ "$account" == "$TARGET_ACCOUNT" ]] || { echo "AWS identity does not match the intended account." >&2; exit 2; }
root=$(git rev-parse --show-toplevel)
cd "$root"
commit=$(git rev-parse HEAD)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir -p "$work/docker" "$work/source"
git archive "$commit" | tar -x -C "$work/source"
stack_output() {
  aws cloudformation describe-stacks --region "$AWS_REGION" --stack-name "$BOOTSTRAP_STACK" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue | [0]" --output text
}
repo=$(stack_output ImageRepositoryName)
uri=$(stack_output ImageRepositoryUri)
registry=${uri%%/*}
[[ "$registry" == "$TARGET_ACCOUNT.dkr.ecr.$AWS_REGION.amazonaws.com" && "$uri" == "$registry/$repo" ]] || {
  echo "Registry does not belong to the selected account, region and stack." >&2; exit 2;
}
# Preserve the builder's network route in the isolated ECR login directory.
source_docker_config=${DOCKER_CONFIG:-"$HOME/.docker"}/config.json
export DOCKER_CONFIG="$work/docker"
if [[ -f "$source_docker_config" ]]; then
  node --input-type=module - "$source_docker_config" "$DOCKER_CONFIG/config.json" <<'JS'
import {readFileSync, writeFileSync} from 'node:fs';
try {
  const {proxies} = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  if (proxies !== undefined) {
    if (!proxies || typeof proxies !== 'object' || Array.isArray(proxies)) throw Error();
    writeFileSync(process.argv[3], JSON.stringify({proxies}), {mode: 0o600, flag: 'wx'});
  }
} catch {
  console.error('Could not load the Docker client proxy settings.');
  process.exitCode = 1;
}
JS
fi
aws ecr get-login-password --region "$AWS_REGION" | docker login --username AWS --password-stdin "$registry" >&2
publish() {
  local tag="$1" dockerfile="$2" out
  if ! out=$(aws ecr describe-images --region "$AWS_REGION" --repository-name "$repo" --image-ids "imageTag=$tag" \
      --query 'imageDetails[0].imageDigest' --output text 2>"$work/lookup-error"); then
    if ! grep -q '(ImageNotFoundException)' "$work/lookup-error"; then cat "$work/lookup-error" >&2; return 1; fi
    docker buildx build "${build_options[@]}" --platform linux/amd64 --provenance=false --file "$work/source/$dockerfile" --tag "$uri:$tag" --push "$work/source" >&2 || return 1
    out=$(aws ecr describe-images --region "$AWS_REGION" --repository-name "$repo" --image-ids "imageTag=$tag" \
      --query 'imageDetails[0].imageDigest' --output text) || return 1
  fi
  [[ "$out" =~ ^sha256:[a-f0-9]{64}$ ]] || { echo "ECR returned an invalid manifest digest." >&2; return 1; }
  printf '%s@%s\n' "$uri" "$out"
}
# Lambda accepts a single Linux image manifest. Pin both artifacts to the whole source commit.
worker_image=$(publish "worker-$commit" Dockerfile)
lambda_image=$(publish "lambda-$commit" Dockerfile.lambda)
printf '{"workerImage":"%s","lambdaImage":"%s"}\n' "$worker_image" "$lambda_image"
