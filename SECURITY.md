# Security Policy

Augents builds on NanoClaw and retains its upstream security guidance. Use the reporting channel for the project concerned.

## Reporting a Vulnerability

### Augents

Please do not report a vulnerability, credential leak, or private information in a public issue or pull request. If the Augents repository is public and private vulnerability reporting is enabled, [report the vulnerability privately](https://github.com/Auwuua/Augents/security/advisories/new). If that feature is unavailable, open an issue asking only for a private reporting contact; do not disclose details or credentials there.

Once you have a private channel, include the affected commit or version, the impact, and a minimal reproduction. Redact credentials and personal data. Non-sensitive bug reports and suggestions may use the [Augents issue tracker](https://github.com/Auwuua/Augents/issues).

### NanoClaw (upstream)

The original NanoClaw reporting policy below applies to the upstream NanoClaw project only. Do not use those reporting channels for Augents-specific issues or private deployment information.

If it could be exploited on a normal, correctly configured install, do not open
a public issue. [Report it privately](https://github.com/nanocoai/nanoclaw/security/advisories/new)
through GitHub's private vulnerability reporting. A maintainer applies
`kind/security` only when disclosure is safe.

Public defense-in-depth ideas that are **not** exploitable vulnerabilities go
through the [Security hardening issue form](https://github.com/nanocoai/nanoclaw/issues/new?template=security-hardening.yml)
instead.

## Security model

The threat model, trust boundaries, and container-isolation details live in
[docs/SECURITY.md](docs/SECURITY.md); the canonical, continuously-verified
version is at [docs.nanoclaw.dev/concepts/security](https://docs.nanoclaw.dev/concepts/security).

For Augents-specific permissions and data boundaries, see the [deployment guide](docs/augents-deployment.md) and [runtime guide](docs/augents-runtime.md). Keep private deployment state outside version control and grant only the capabilities each Augent needs.
