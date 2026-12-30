# Augents

[English](README.md) · 简体中文

**Augents**（Auwuua's agents）是一个面向常驻、主动型个人智能体的框架，支持自定义性格和能力。Augents 基于 NanoClaw 构建，在本地 Docker 容器中运行，通过 Slack 与你互动。

Augents 可以自我唤醒、独立开展任务、记住重要的事情，并在合适的时候主动联系你。你可以拥有一位个人助理、一位朋友，也可以创建拥有不同角色的 Augent。

[快速开始](#快速开始) · [安装指南](docs/augents-deployment.md) · [个性化配置](#个性化配置) · [系统架构](#系统架构)

## Augents 能做什么？

### 管家 Augent（Assistant）

管家可以帮助你管理日程、保持专注、推进计划。在获得你的授权后，它可以结合 aTimeLogger、Apple Calendar 等数据源了解你的当前状态。

![管家 Augent 能力关系图](assets/augents-assistant-relations.svg)

**Observations 模块**为管家提供贯穿一天的主动行动机会：

- **晨间：** 在你睡醒后向你问好，并帮助你规划新的一天。
- **日间：** 在有需要时联系你，提醒专注，或在长时间工作后建议休息。
- **晚间：** 提醒睡觉时间，保持健康的作息。

你也可以让管家在特定时间提醒你。管家会为这项任务安排一次自唤醒。

### 朋友 Augent（Friend）

朋友是拥有自己性格、兴趣和偏好的对话型智能体。你可以让它自由探索你们聊过的话题、发现有意思的书籍或电影，或者主动和你聊聊它感兴趣的事情。

![朋友 Augent 能力关系图](assets/augents-friend-relations.svg)

朋友可以在你设定的时间窗口内定期唤醒，不需要追踪你的活动。它可以自己决定如何利用这段时间，以及是否与你分享什么。

### 想要其他角色？

管家和朋友只是两个起点。你可以通过编辑 `persona.md` 来定义自己的 Augent 的角色和性格，在设置中选择它的能力和工具，或者接入符合自己需求的自定义功能和 MCP 工具。

## 核心功能

- **主动行动。** Observations 模块提供例行唤醒机会；Augent Scheduler 允许 Augent 自行安排未来的任务和提醒。每个 Augent 可以根据情况决定是否联系你，并在配置允许的范围内调整自己的例行唤醒安排。
- **性格与角色。** 通过可编辑的 Markdown 文档定义每个 Augent 的角色、沟通风格与主动行动方式。
- **记忆。** Augent 可以通过自己的 Markdown 工作便签记录计划和偏好，也可以选择启用 NanoClaw 的结构化长期记忆。
- **个人工作区。** 每个 Augent 都可以拥有独立的 Docker 工作区，读写自己的文件。你也可以授权它只读访问指定的个人文件，并与源文件保持同步。
- **可扩展的工具。** 支持网络搜索、日历与时间追踪等功能，也可以通过 MCP 接入自己的工具。
- **可靠的消息收发。** 通过 Slack 与 Augent 对话，并在连接中断后恢复遗漏的顶层私信。

## 快速开始

### 准备工作

- Git、兼容 Bash 的终端、Node.js 24 和 pnpm 10.34.9。
- 安装并运行 Docker。目前已在 macOS 上测试，Linux 和 Windows/WSL2 尚未独立验证。
- 一个允许你创建和安装自己应用的 Slack 工作区。
- 一个拥有 Codex 使用权限的 ChatGPT 账号，或 OpenAI API key。

不需要安装 Codex 桌面端或预先安装 Codex CLI。时间追踪与日历接入均为可选功能。

### 安装你的第一个 Augent

请参照[分步安装指南](docs/augents-deployment.md#first-installation)中的命令和设置完成安装。

1. **初始化与构建。** 创建私人部署目录，组装运行环境并构建 Docker 镜像。
2. **连接模型。** 配置 OneCLI 并完成 Codex 认证。
3. **连接 Slack。** 创建并安装 Slack 应用，配置 tokens 并登记自己的 Slack 成员 ID。
4. **启动。** 检查设置、启动 Host，然后给你的管家发送一条私信。

全新部署默认只启用管家的聊天功能。之后你可以按需启用朋友、自动唤醒、数据源以及其他能力。

为了让 Augents 随时可用，请保持 Host 所在的电脑开机、唤醒并连接网络。自动唤醒与普通对话一样会消耗模型额度。

## 个性化配置

你的私人设置位于 `Deployment/settings/`，与框架代码分开存放：

| 文件 | 配置内容 |
| --- | --- |
| `augents-settings.json` | Augent 的名字、模型参数、启用状态及能力 |
| `observations-settings.json` | 时区、唤醒安排与授权的数据源 |
| 各 Augent 的 `persona.md` | 角色、性格和沟通方式 |
| `.env` | 私人服务配置及各项接入凭据 |

你可以从[示例 persona](templates/augents/)开始，按自己的需求进行调整。每个 Augent 的能力和私人信息访问权限均可独立配置。请勿将私人部署目录和凭据加入版本控制。

## 系统架构

![Augents 系统架构](assets/augents-system-architecture.svg)

Augents 构建于 NanoClaw 的 agent 运行框架之上。一个共享的 Host 连接 Slack 与相互隔离的 Docker 会话，负责分发用户消息和自动唤醒事件。每个会话拥有各自的 persona、对话历史、记忆、工作区及已启用的工具。

目前的模型接入通过 OneCLI 凭据网关使用 Codex。框架及持久化状态保存在本地；调用模型或外部工具时所需的消息和信息可能会发送给相应的服务。

## 开发计划

Augents 正在积极开发中，以赋予智能体们更多主动行动的能力。我们的计划中的功能包括：

- 接入更多社交与通讯平台，如 Discord 和微信。
- 更灵活、更有效的长期记忆机制。
- 接入更多模型服务与数据源，适配不同的个人工作流。
- 为 Augent 提供浏览器和移动设备操作能力，使其能够直接与网页和应用互动。

如果你也对个人智能体感兴趣，欢迎一起参与开发、分享新的想法！

## 更多文档

- [部署与配置](docs/augents-deployment.md)
- [运行机制与工具](docs/augents-runtime.md)
- [Observations 模块与唤醒安排](docs/augents-observations.md)
- [Slack 消息恢复](docs/augents-slack-dm-recovery.md)

## 基于 NanoClaw 构建

Augents 基于 [NanoClaw](https://github.com/nanocoai/nanoclaw) 的 `v2026.11.0` 版本开发。NanoClaw 提供智能体生命周期管理、隔离执行、消息收发和模型接入等能力；Augents 在此基础上加入主动状态感知、自唤醒、个人工具以及可定制的角色。

详见 [NanoClaw 原版 README](docs/upstream/README.md) 与[上游贡献者名单](docs/upstream/CONTRIBUTORS.md)。Augents 保留 NanoClaw 的 [MIT 许可证](LICENSE)及原始版权声明。
