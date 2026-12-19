#!/bin/bash
set -e
# A native shell shares the employee UID. Keep the broker capability out of the
# resident's initial process environment, which same-UID processes can inspect.
if [[ "$1" == node && "$2" == src/resident.mjs && -n "${PEROTTINO_EMPLOYEE_CAPABILITY:-}" ]]; then
  # Use a pipe: the init process may inherit its read end, and consuming it is final.
  exec 3< <(printf '%s' "$PEROTTINO_EMPLOYEE_CAPABILITY")
  unset PEROTTINO_EMPLOYEE_CAPABILITY
  shift
  set -- node --disable-sigusr1 "$@" --employee-capability-fd=3
fi
# Install the subreaper only after cleaning its initial environment.
if [[ $$ == 1 ]]; then
  exec /usr/bin/tini -- /usr/local/bin/docker-entrypoint.sh "$@"
fi
exec "$@"
