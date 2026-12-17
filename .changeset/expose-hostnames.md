---
localtree: minor
---

## New Features

### Service Hostname References

Reference any managed HTTP service’s hostname in `env` with `${<service>.hostname}`.

- Resolves to the worktree’s local hostname normally and to the public hostname with `--expose`.
- Works in project `env`, service `env`, builds, hooks, `localtree run`, and `localtree exec`.

## Improvements

### Automatic Vite Allowed Hosts on `--expose`

When running `localtree start --expose`, Localtree adds each exposed app’s public hostname to
`__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS` for that service.

- Vite development servers and default preview servers accept public tunnel hostnames without extra
  configuration.
- Existing entries in `__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS` are preserved (comma-separated lists
  require Vite 8.1 or later).
