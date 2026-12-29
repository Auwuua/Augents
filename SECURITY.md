# Security policy

## Reporting a vulnerability

Please do not report a vulnerability, credential leak, or private information in a public issue or pull request.

If the repository is public and private vulnerability reporting is enabled, use [Report a vulnerability](https://github.com/Auwuua/Augents/security/advisories/new) in the Augents repository. If the feature is unavailable, open a regular issue asking only for a private reporting contact; do not include any vulnerability details or credentials. Include the affected version or commit, the impact, and a minimal reproduction when you have a private channel. Redact credentials and personal data.

Non-sensitive bug reports and suggestions may use the ordinary [Augents issue tracker](https://github.com/Auwuua/Augents/issues).

## Security model

Augents inherits NanoClaw's container and credential boundaries. See the [upstream security model](docs/SECURITY.md) and the [Augents deployment](docs/augents-deployment.md) and [runtime](docs/augents-runtime.md) guides for agent permissions, original-DM routing, and workspace and file access. Keep private deployment state outside version control and grant only the capabilities each Augent needs.
