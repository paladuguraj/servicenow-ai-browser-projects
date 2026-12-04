# Security

## ServiceNow credentials

Never commit ServiceNow credentials to this repository.

Provide credentials only through Cursor Secrets or process environment variables:

- `SN_INSTANCE_URL`
- `SN_USERNAME`
- `SN_PASSWORD`

A local gitignored `.env` (or another path selected with `ENV_FILE`) is acceptable for local development. Do not commit `.env`, `env.example`, password templates, tokens, or key material.

## If credentials leak

1. Rotate the ServiceNow password or token immediately on the affected instance.
2. Revoke any exposed API tokens or integration credentials.
3. Confirm the secret is removed from the working tree and is covered by `.gitignore`.
4. Treat any previously pushed credential as compromised even if later deleted from git history.
