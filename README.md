# Augents

English · [中文](README.zh-CN.md)

**Augents** (Auwuua's agents) is a framework for always-on, proactive personal agents with customizable personalities and capabilities. Built on NanoClaw, Augents run locally in Docker containers and interact with you through Slack.

Augents can wake themselves up, work on tasks independently, remember what matters, and reach out when appropriate. Run an assistant, a friend, or create your own Augents with different roles.

[Quick start](#quick-start) · [Installation guide](docs/augents-deployment.md) · [Configuration](#make-it-your-own) · [System architecture](#system-architecture)

## What can I use it for?

### Assistant Augent

An Assistant helps you manage your day, stay focused, and follow through on plans. With your permission, it can use real-world context from data sources such as aTimeLogger and Apple Calendar to understand what you are doing.

![Assistant Augent capability map](assets/augents-assistant-relations.svg)

The **Observations module** gives the Assistant opportunities to act throughout your day:

- **Morning:** greet you and help you plan the day ahead.
- **Day:** check in when useful, help you remember commitments, or suggest a break during a long work session.
- **Bedtime:** remind you to wind down and keep a healthy routine.

You can also ask it to remind you for something at a specific time. The Assistant can schedule its own wake for that task.

### Friend Augent

A Friend is a conversational agent with its own personality, interests, and preferences. Give it the freedom to explore a topic you discussed, discover a book or film, or start a conversation about something it finds interesting.

![Friend Augent capability map](assets/augents-friend-relations.svg)

A Friend can wake at regular intervals in a time window you choose, without needing to track your activities. It can decide how to spend that time and whether to share something with you.

### Need another role?

Assistant and Friend are just two starting points. Create your own Augent by defining its role and personality in a `persona.md` file. Choose its capabilities and tools in the settings, or extend the framework with custom integrations and MCP tools tailored to your needs.

## Core features

- **Proactive initiative.** Observations provides routine opportunities to act; the Augent Scheduler lets agents arrange their own future tasks and reminders. Each Augent can decide whether to contact you and may adjust its own routine within configured limits.
- **Personalities and roles.** Define how each Augent thinks about its role, communicates, and takes initiative using an editable Markdown persona.
- **Memory.** Augents can maintain their own Markdown working notes for ongoing plans and preferences, with optional structured NanoClaw memory for longer-term information.
- **Personal workspaces.** Give each Augent an independent Docker workspace to read and write its own files. You can grant read-only access to selected personal files that stay synchronized with their originals.
- **Extensible tools.** Enable web search and integrations for your schedule or time tracking. Extend the framework with your own MCP tools.
- **Reliable messaging.** Talk to your Augents in Slack and recover missed top-level private messages after connection interruptions.

## Quick start

### Before you begin

- Git, a Bash-compatible terminal, Node.js 24, and pnpm 10.34.9.
- Docker installed and running. macOS is the tested platform; Linux and Windows/WSL2 have not yet been independently validated.
- A Slack workspace where you can create and install your own app.
- A ChatGPT account with Codex access or an OpenAI API key.

No Codex Desktop app or pre-installed Codex CLI is required. Time tracking and calendar integration are optional.

### Install your first Augent

Follow the [step-by-step installation guide](docs/augents-deployment.md#first-installation) for the commands and settings.

1. **Initialize and build.** Create a private deployment, assemble the runtime, and build the Docker image.
2. **Connect your model.** Set up OneCLI and authenticate Codex.
3. **Connect Slack.** Create and install your Slack app, configure its tokens, and enroll your own Slack member ID.
4. **Start.** Check your setup, launch the Host, and send your Assistant a private message.

A fresh setup enables the Assistant for chat only. You can enable the Friend and optional automatic wakes, data sources, and other capabilities whenever you are ready.

Keep your host computer awake and connected when you want Augents to be available. Automatic wakes use model quota just like ordinary conversations.

## Make it your own

Your private settings live in `Deployment/settings/`, separate from the framework checkout:

| File | What you control |
| --- | --- |
| `augents-settings.json` | Names, model settings, enabled Augents, and their capabilities |
| `observations-settings.json` | Timezone, wake schedules, and authorized data sources |
| Each Augent's `persona.md` | Its role, personality, and communication style |
| `.env` | Private service configuration and integration credentials |

Start with the [example personas](templates/augents/) and tailor them to your needs. Each Augent's capabilities and access to private information are configured independently. Keep your private deployment and credentials out of version control.

## System architecture

![Augents system architecture](assets/augents-system-architecture.svg)

Augents runs on top of the NanoClaw agent runtime. A single Host connects Slack with independently isolated Docker sessions and routes both incoming messages and automatic wakes. Each session has its own persona, conversation history, memory, workspace, and enabled tools.

The current model integration uses Codex through the OneCLI credential gateway. The framework and durable state run locally, while messages and information needed for model calls or external tools may be sent to the corresponding services.

## Roadmap

Augents is under active development, with the goal of giving personal agents more ways to act independently and become useful companions in everyday life. Planned features include:

- Support for more messaging platforms, such as Discord and WeChat.
- More flexible and effective long-term memory mechanisms.
- Broader model and data-source integrations to support different personal workflows.
- Browser and mobile device capabilities for Augents to interact with apps and the web directly.

If you are interested in building the future of personal agents, contributions and new ideas are welcome!

## Further reading

- [Deployment and configuration](docs/augents-deployment.md)
- [Runtime features and tools](docs/augents-runtime.md)
- [Observations and wake schedules](docs/augents-observations.md)
- [Slack message recovery](docs/augents-slack-dm-recovery.md)

## Built on NanoClaw

Augents extends [NanoClaw](https://github.com/nanocoai/nanoclaw), based on upstream `v2026.11.0`. NanoClaw provides the agent lifecycle, isolated execution, messaging, and model integration. Augents builds on that foundation with proactive Observations, agent self-awakening, personal tools, and configurable roles.

See the [original NanoClaw README](docs/upstream/README.md) and [upstream contributors](docs/upstream/CONTRIBUTORS.md) for reference. Augents retains NanoClaw's [MIT license](LICENSE) and original copyright notice.
