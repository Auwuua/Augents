# Contributing to Augents

Bug fixes, documentation, and improvements to Augents are welcome. See the [README](README.md) for the project's scope and the [installation guide](docs/augents-deployment.md) for a local development setup.

## Issues and pull requests

- Check existing [issues](https://github.com/Auwuua/Augents/issues) and pull requests before starting. Describe the problem or use case clearly.
- Keep changes focused and explain their effect on users. Use a separate private deployment for testing, rather than a running personal instance.
- Include the commands and results of the checks you ran, and identify anything not tested. Review AI-assisted changes yourself before submitting.
- Do not share credentials, personal conversations, private settings or files. Follow [SECURITY.md](SECURITY.md) for vulnerabilities.

For code changes, run the applicable [local checks](docs/build-and-runtime.md#local-development-checks), including the Augents setup tests where relevant. Feature changes should preserve independent Augent permissions and session state, and document any new settings or migration steps.

Augents builds on [NanoClaw](https://github.com/nanocoai/nanoclaw) and retains its [MIT license](LICENSE). Upstream runtime design and extension guidance are available in the [technical documentation](docs/skills-model.md).
