FROM node:24.19.0-bookworm-slim@sha256:a9f5f7c91a432850b2a8a7797adf5eadb6c733ceed61167806cee7ea7fbc29df AS dependencies
WORKDIR /build
COPY package.json package-lock.json ./
# An optional public CA is available to npm only during this build step.
RUN --mount=type=secret,id=build_ca \
    if [ -f /run/secrets/build_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/build_ca; fi; \
    npm ci --omit=dev --include=optional --ignore-scripts --no-audit --no-fund \
    && rm -rf node_modules/@aws-sdk/client-ec2 node_modules/@aws-sdk/client-elastic-load-balancing-v2 node_modules/@aws-sdk/client-iam node_modules/@aws-sdk/client-secrets-manager node_modules/@aws-sdk/client-ecs node_modules/@aws-sdk/client-s3 node_modules/@aws-sdk/client-sesv2

FROM node:24.19.0-bookworm-slim@sha256:a9f5f7c91a432850b2a8a7797adf5eadb6c733ceed61167806cee7ea7fbc29df
ENV NODE_ENV=production
# Native HTTPS clients discover this system bundle independently of Node's TLS configuration.
RUN mkdir -p /etc/ssl/certs \
    && node -e 'require("node:fs").writeFileSync("/etc/ssl/certs/ca-certificates.crt", require("node:tls").rootCertificates.join("\n") + "\n", {mode: 0o644})'
# The signed Debian snapshot pins Git, headless Chromium and its native libraries.
# Use GitHub's upstream amd64 CLI release for current PR APIs.
RUN --mount=type=secret,id=build_ca,mode=0444 \
    printf '%s\n' 'deb [check-valid-until=no] https://snapshot.debian.org/archive/debian/20261115T000000Z/ bookworm main' > /tmp/worker.list \
    && apt_config='-o Dir::Etc::sourcelist=/tmp/worker.list -o Dir::Etc::sourceparts=-' \
    && if [ -f /run/secrets/build_ca ]; then apt_config="$apt_config -o Acquire::https::CAInfo=/run/secrets/build_ca"; fi \
    && apt-get $apt_config update \
    && /usr/lib/apt/apt-helper $apt_config download-file \
       https://github.com/cli/cli/releases/download/v2.106.1/gh_2.106.1_linux_amd64.deb /tmp/worker-gh.deb \
       SHA256:a59bff59fb9652db1047e4574d0cdfb8be907fbc46921edea60555b3a43abcf8 \
    && apt-get $apt_config install -y --no-install-recommends awscli git tini /tmp/worker-gh.deb \
       chromium-headless-shell fonts-liberation \
    && test -x /usr/bin/chromium-headless-shell \
    && rm -rf /var/lib/apt/lists/* /tmp/worker.list /tmp/worker-gh.deb \
    && aws --version \
    && git config --system credential.https://github.com.helper '!/usr/bin/gh auth git-credential' \
    && install -d -m 0700 -o node -g node /work
ENV PEROTTINO_WORKSPACE=/work
WORKDIR /app
COPY package.json ./
COPY infra/WORKSPACE.md infra/examples/public-https.json ./reference/
COPY infra/RESIDENT-TOOLS.md ./reference/
COPY scripts/prove-project.mjs scripts/prove-native.mjs scripts/prove-dns.mjs ./scripts/
COPY scripts/workspace.mjs scripts/publish-site.mjs ./scripts/
COPY --chmod=0755 scripts/employee-inbox.mjs scripts/employee.mjs ./scripts/
RUN ln -s /app/scripts/employee-inbox.mjs /usr/local/bin/employee-inbox \
    && ln -s /app/scripts/employee.mjs /usr/local/bin/employee
COPY src/product-outputs.mjs ./src/
COPY src/bedrock-models.mjs src/bedrock-converse.mjs ./src/
COPY src/company-settings.mjs src/inference-settings.mjs src/resident-cadence.mjs src/workspace-checkpoint.mjs ./src/
COPY src/workspace-runtime.mjs src/workspace-browser.mjs src/company-principles.mjs src/role-diagnostics.mjs src/ecs-diagnostics.mjs src/project-git-review.mjs ./src/
COPY src/command-observation.mjs ./src/
COPY src/mapping-diagnostics.mjs ./src/
COPY src/employee-turn.mjs src/employee-reply.mjs src/conversations.mjs src/reorg-direction.mjs src/inbox-health.mjs ./src/
COPY --from=dependencies /build/node_modules ./node_modules
COPY src/browser-outcome.mjs src/telemetry.mjs src/company-worker.mjs src/company-capabilities.mjs src/mail-workspace.mjs src/file-limits.mjs src/payment-request-input.mjs src/project-source.mjs src/company-decisions.mjs src/company-governance.mjs src/company-agenda.mjs src/request-id.mjs src/company-work.mjs src/company-run.mjs src/company-notifications.mjs src/company-events.mjs src/foundation-records.mjs src/resident.mjs src/employee-store.mjs src/employee-identity.mjs src/headcount.mjs src/cloud-store.mjs src/agent.mjs src/aws-denials.mjs src/native-activity.mjs src/turn-meter.mjs src/codex-traces.mjs src/model-usage.mjs src/agentcore-browser.mjs src/browser.mjs src/renderer.mjs src/private-socket.mjs src/executive.mjs ./src/
RUN chmod -R a+rX,go-w src scripts package.json reference \
    && node node_modules/@openai/codex/bin/codex.js --version \
    && node --input-type=module -e "await import('./src/cloud-store.mjs'); await import('./src/company-worker.mjs')"
# The resident consumes its broker capability at startup before any model runs.
COPY --chmod=0755 src/employee-entrypoint.sh /usr/local/bin/employee-entrypoint
USER 1000:1000
# Check directory traversal and the bundled template as the deployed task user.
RUN node --input-type=module -e "await import('./scripts/prove-project.mjs'); await import('./scripts/prove-native.mjs'); await import('./scripts/prove-dns.mjs'); await import('./src/workspace-runtime.mjs')" \
    && node scripts/workspace.mjs help >/dev/null && employee-inbox help >/dev/null && employee --help >/dev/null
ENTRYPOINT ["/usr/local/bin/employee-entrypoint"]
# Each resident employee checks its deliveries and personal agenda in its own task.
CMD ["node", "src/resident.mjs"]
