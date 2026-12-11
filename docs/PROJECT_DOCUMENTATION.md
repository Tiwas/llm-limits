# Project Documentation

## Architecture

LLM Limits is an Electron application with three runtime layers:

- `src/main/` owns provider polling, remote processes, persistence, window lifecycle, tray integration, and IPC handlers.
- `src/preload/` exposes a narrow `window.api` bridge to the renderer.
- `src/renderer/` renders the floating quota monitor and settings UI with React.

Provider credentials remain in their source environment. The renderer receives normalized status and quota data, not raw authentication files.

## Codex Account A/B Flow

`src/main/services/codex_remote.ts` connects directly to `devserver` using a pooled, in-process Node.js `ssh2` client (no `ssh.exe` or `cmd.exe` subprocesses). It reads host, user, port, and `IdentityFile` settings for `devserver` from `~/.ssh/config` and verifies the remote server's host key against `~/.ssh/known_hosts` (supporting plain, wildcard, and OpenSSH hashed `|1|...` entries; failing closed if unknown or revoked). Account A uses `~/.codex-account-a`; account B uses `~/.codex-account-b`.

Each background poll opens two lightweight multiplexed SSH `exec` channels on the pooled connection (automatically reconnecting once if a cached socket went stale) and performs:

1. `account/read` with `refreshToken: false` to read non-secret identity metadata.
2. `account/rateLimits/read`, retaining only the reset-credit `availableCount` and discarding any detail rows.
3. Normalization of the shorter and longer rate-limit windows into session and period display fields.
4. Immediate closure of each isolated exec channel/app-server session while keeping the shared SSH transport warm for subsequent polls (closed cleanly on `before-quit` or when `devserver A/B` is disabled).

The status path never reads `auth.json`, changes the shared Codex auth link, stops Codex processes, or consumes a reset credit.

## Codex Reauthentication

Settings can start `account/login/start` with the `chatgptDeviceCode` mode for account A or B. The app-server returns a verification URL and one-time code. Only trusted HTTPS OpenAI or ChatGPT URLs can be opened by the main process.

The isolated app-server writes successful authentication back to the selected remote account directory. The UI listens for `account/login/completed`, reports success or failure, and refreshes quota data after success.

## Claude and Other Providers

Claude continues to use the existing Windows Electron session and stored Windows configuration. Gemini uses its API key when configured, and only invokes the Windows `gcloud` CLI fallback when `gcloudEnabled` is explicitly enabled in Settings. All remaining local CLI helpers (`gcloud.ts`, `check-cli-paths`, and local Codex CLI warmup) pass `windowsHide: true` so Windows never opens console windows. The original local Windows Codex source remains available when devserver monitoring is disabled.

## Security Boundaries

- Remote account paths and `exec` commands are fixed constants; renderer input cannot select arbitrary commands or paths.
- SSH host keys are strictly verified in constant time against `~/.ssh/known_hosts` before opening any remote channel.
- Remote JSON is parsed as untrusted protocol data and non-JSON output is ignored.
- Authentication URLs are restricted to HTTPS OpenAI and ChatGPT domains.
- Tokens, private keys, and authentication-file contents are never logged or sent to the renderer.
- Reset-credit counts are read-only; the application does not call the reset-credit consumption method.
