# Releasing Augents

Release validation is local. This repository does not ship automated GitHub release or image-publishing workflows.

Before publishing a release:

1. Review the intended changes and [local development checks](docs/build-and-runtime.md#local-development-checks). Rehearse the [fresh installation guide](docs/augents-deployment.md#first-installation) with a separate deployment and runner image.
2. Verify distinct Augent enrollments and permissions. Record which checks use synthetic credentials or responses, and which have been tested against real services.
3. Check that no credentials, personal files, conversations, or private deployment state are included. Keep upstream attribution and the [MIT license](LICENSE).
4. Document user-visible changes, migration steps and known limitations. Publish only the reviewed commit in the [Augents repository](https://github.com/Auwuua/Augents).

The retained release-notes helper is optional. If using it for Augents, pass `--repo Auwuua/Augents` and `--since <previous Augents ref>` explicitly so it does not query the upstream project or inherited history.

The retained NanoClaw runtime has its own versioning and upstream release history; the initial Augents release does not adopt NanoClaw's publication workflow.
