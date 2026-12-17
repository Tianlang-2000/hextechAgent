# Codex 接入说明

## 接入方式

海克斯通过标准输入和标准输出启动本机进程：

```sh
codex app-server --listen stdio://
```

Electron 主进程发送 JSON-RPC 请求，接收账号、额度、回合状态和模型结果。模型推理和工具运行由 Codex 提供。

默认卡牌工作台使用 App Server 读取本机会话。文件巡检模式使用独立的分析会话。两种模式都复用本机 Codex 能访问的登录与配置。

官方协议说明：[Codex App Server](https://learn.chatgpt.com/docs/app-server)。本文中的具体字段对应本项目实现，不表示所有未来版本都保持兼容。

## 登录与程序定位

安装版已经包含官方 Codex `0.177.4` Windows x64 组件，使用软件中的「登录 ChatGPT」即可在浏览器授权，无需安装 CLI 或执行命令。开发环境仍可选择在终端执行：

```sh
codex login
```

使用 ChatGPT 账号完成登录。当前实现接受 `chatgpt` 和 `chatgptAuthTokens` 账号类型；仅配置 API Key 不满足这个 Demo 的登录检查。

优先使用安装包资源目录中的组件，其次检查开发环境和本机现有安装。自定义程序路径收在「高级选项」。模型、推理强度和速度在独立的「模型与推理」区域选择。

连接检查和刷新时分页读取 `model/list`，使用返回的模型、`supportedReasoningEfforts` 和 `serviceTiers` 构建选项，兼容旧的 `additionalSpeedTiers`。目录不代表账号权限。设置以 `model`、`reasoningEffort`、`serviceTier` 保存在本机；分析及选牌回合通过 `turn/start` 的 `model`、`effort`、`serviceTier` 传入。空值不覆盖连接配置，标准速度显式发送 `default`。调用前校验模型及档位，阻止无效组合进入推理回合。

## 独立检查连接

```sh
npm run check:codex
```

检查会读取账号状态及额度数据，不发起模型任务，也不扫描桌面。

需要验证真实分析时执行：

```sh
npm run check:codex -- --analyze
```

它仅向模型提供一段固定示例，并校验三个方案的返回结构。这一步会使用 Codex 额度。

## 待办卡牌协议

- `thread/list` 按工作目录、更新时间和本机来源读取会话元数据。项目目录建议使用同一 `cwd` 字符串匹配，优先复用桌面项目主目录。
- `thread/turns/list` 每个会话最多读取最近 3 页，每页 12 轮。最新消息优先，单条最多 8000 个 UTF-16 代码单元，合计最多 32000，超长消息保留头尾。历史读取不修改原始对象。每个项目最多保存 100 份会话摘要。分析输入限于已完成回合的用户文字和助手回复，并限制节选总长度。原始完整历史不写入海克斯的卡牌库。
- 临时 `thread/start` 和带 `outputSchema` 的 `turn/start` 在应用数据目录生成卡牌。回合使用只读沙箱，关闭用于文件执行的 shell 工具、网络工具、连接应用和已配置的 MCP 服务，并校验依据是否确实出现在所给节选中。出牌用的上下文由海克斯的项目笔记和会话节选提供。模型留空时，选择 `model/list` 中的默认模型。
- 确认执行后，先检查会话是否空闲和工作目录是否匹配，再用 `thread/resume` 接续或 `thread/start` 新建。只发送一次 `turn/start`，记录回合 ID，停止时使用 `turn/interrupt`。运行中断后不自动重发。
- 仅打开草稿时，接续原会话使用官方的 `codex://threads/<id>` 桌面链接，打开前通过 `thread/read` 核对目标目录。新任务使用 `codex://threads/new?path=...&prompt=...` 打开原生草稿。海克斯复制可编辑的任务指令，发送后的执行归 Codex 管理。
- 新草稿在同一目录里只有一个首条用户消息完全匹配的新会话时，海克斯保存它的 ID。可在卡牌记录内手动关联其他同目录会话。

[App Server 协议](https://learn.chatgpt.com/docs/app-server) · [桌面会话链接](https://learn.chatgpt.com/docs/reference/commands#deep-links)

## 文件巡检的调用顺序

| 阶段 | 方法 | 用途 |
| --- | --- | --- |
| 建立连接 | `initialize` → `initialized` | 注册客户端信息并完成握手 |
| 检查账号 | `account/read` | 确认当前登录类型 |
| 读取额度 | `account/rateLimits/read` | 更新可用额度状态 |
| 开始分析 | `thread/start` | 创建独立线程并设置工作目录、沙箱与模型 |
| 发起任务 | `turn/start` | 提供文本输入和可选的结构化输出约束 |
| 接收结果 | `item/completed`、`turn/completed` | 收集最终消息并确认回合完成 |
| 接收额度变化 | `account/rateLimits/updated` | 判断是否需要停止 |

每个模型任务使用新的线程；继续深入时，由海克斯显式补入上一轮问题和报告，不依赖桌面窗口里的对话状态。

## 方案结构与展示条件

问题分析通过 `outputSchema` 请求结构化结果，包含：

```text
hasIssue: 是否发现问题
title / summary / category: 问题说明
evidence: 文件依据
plans: 三个方案
  id / title / subtitle / description
  steps / effort / risk
```

`hasIssue=false` 时不出牌。发现问题时，海克斯还会校验方案数量、不同的 ID 和必要字段，避免生成过程中提前显示半张牌。

## 权限与停止

- 分析回合使用 `read-only` 线程沙箱和 `readOnly` 回合策略。
- 开启可写模式并选牌后，使用 `workspace-write` 线程沙箱和 `workspaceWrite` 回合策略，指定监听目录为可写根。
- 两种回合都将工具网络访问设置为关闭；这不等于模型推理在离线运行。
- `approvalPolicy` 为 `never`，不会自动批准额外权限；交互式工具请求不会转发给其他服务。
- 取消或停止时关闭 App Server；Windows 同时尝试终止该进程的子进程树。

这些策略仍由所安装 Codex 的实现和本机管理配置执行。扫描过滤不等同于 Codex 工具读取范围的隔离。

## 额度与错误

优先读取多额度桶中的 Codex 数据，没有对应数据时回退到单桶结果。根据有效窗口的最高已用比例计算界面剩余百分比；缺少数据时显示不可用。

检测到额度耗尽会停止监听和模型任务。登录失效、程序不存在、无效结果、协议错误或超时会进入错误状态，等待用户处理并重新开始。单次协议请求超时为 30 秒，模型回合超时为 5 分钟。

登录由独立的连接管理器处理：`account/login/start` 返回官方授权页后打开浏览器，收到匹配的 `account/login/completed` 后重新读取账号，确认后显示就绪。支持取消及超时，不会在登录检查时调用模型。只允许打开官方 HTTPS 登录域名，不接收用户密码或手动令牌。

当前没有自动充值或额度重置流程。

## 版本验证范围

开发阶段曾使用 `codex-cli 0.163.0-alpha.10.2` 验证本机登录、额度读取，以及固定示例的三方案真实返回。该记录是一次历史验证，不保证其他账号、模型或客户端版本直接兼容。

升级 Codex 后，建议先运行连接检查，再用独立测试目录进行一次真实分析。
