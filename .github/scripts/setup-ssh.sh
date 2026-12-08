#!/usr/bin/env bash
# Prepare SSH for a deploy job without writing the private key to disk.
#
# Loads SSH_KEY into an ssh-agent, pins host keys from SSH_KNOWN_HOSTS, and
# maps HOST_ALIAS to HOST_NAME (and optional HOST_PORT) so the real address
# never appears in commands or logs. Agent variables are exported to later
# steps through GITHUB_ENV.
set -euo pipefail

for var in SSH_KEY SSH_KNOWN_HOSTS HOST_ALIAS HOST_NAME HOST_USER; do
  if [[ -z "${!var:-}" ]]; then
    echo "Missing $var; check the deploy secrets." >&2
    exit 1
  fi
done

HOST_PORT="${HOST_PORT:-}"
if [[ "$HOST_NAME" =~ ^([^:]+):([0-9]+)$ ]]; then
  HOST_NAME="${BASH_REMATCH[1]}"
  HOST_PORT="${HOST_PORT:-${BASH_REMATCH[2]}}"
fi
if [[ -n "$HOST_PORT" && ! "$HOST_PORT" =~ ^[0-9]+$ ]]; then
  echo "Invalid HOST_PORT: expected a numeric port." >&2
  exit 1
fi

umask 077
mkdir -p ~/.ssh
printf '%s\n' "$SSH_KNOWN_HOSTS" > ~/.ssh/known_hosts
{
  echo "Host $HOST_ALIAS"
  echo "  HostName $HOST_NAME"
  echo "  User $HOST_USER"
  if [[ -n "$HOST_PORT" ]]; then
    echo "  Port $HOST_PORT"
  fi
  cat <<'CONFIG'

Host *
  BatchMode yes
  StrictHostKeyChecking yes
  UserKnownHostsFile ~/.ssh/known_hosts
  ServerAliveInterval 30
CONFIG
} > ~/.ssh/config

eval "$(ssh-agent -s)" >/dev/null
printf '%s\n' "$SSH_KEY" | ssh-add - 2>/dev/null
{
  echo "SSH_AUTH_SOCK=$SSH_AUTH_SOCK"
  echo "SSH_AGENT_PID=$SSH_AGENT_PID"
} >> "$GITHUB_ENV"
