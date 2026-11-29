# 海克斯 Agent

海克斯是一个 Windows 桌面卡牌助手。它从你选中的本机 Codex 项目会话里发现有依据的待办，每件事出一张牌。你可以接续原会话、在项目里开新会话，或把独立任务放到专用目录。

## 从源码启动

需要 Windows x64、Node.js 24 LTS 和 npm。

```sh
npm ci
npm run build
npm start
```

开发时也可以运行 `npm run dev`。首次打开，选择「先体验一下」可以看示例卡牌、模拟交接，无需登录。

## 同步本机 Codex

1. 在「连接与设置」选择 **Codex 模式**。海克斯可以复用本机 Codex 登录，也可以从应用打开官方登录页。
2. 打开侧栏的项目管理。选择已有文件夹，或点击「查找 Codex 目录」并添加想同步的目录。候选目录来自近期本机会话的工作目录。
3. 点击「立即同步」，或点击「开始同步」后按设定间隔检查近期有更新的会话。每张卡可以展开来源原文。
4. 点击「交给 Codex」，检查任务指令再打开 Codex。原会话会打开并复制指令，便于粘贴发送。新会话在指定目录里打开草稿，由你发送。

新会话发出后，原样发送的草稿可以在下次同步时关联到同一个会话。编辑过草稿时，可在卡牌记录里手动关联。移出同步会停止后续检查，已有卡牌和项目笔记仍可保留。

项目笔记用于记录决定和偏好。跳过、稍后和已处理的卡牌也会成为后续出牌的参考。海克斯将选中项目的会话节选和笔记交给 Codex 模型分析，会使用账号额度。桌面交接需要安装注册了 `codex://` 的 ChatGPT 或 Codex 桌面应用。

## 已有文件巡检和报告

「连接与设置 → 文件巡检模式」可以切回此前的单目录巡检、三选一方案和历史报告。已有发布包的使用方式可在对应 [GitHub Release](https://github.com/Tianlang-2000/hextechAgent/releases) 查看。

## 文档

- [使用指南](docs/usage.md)
- [Codex 接入](docs/codex-integration.md)
- [架构说明](docs/architecture.md)
- [开发与打包](docs/development.md)
- [更新记录](CHANGELOG.md)

## 开发命令

```sh
npm test                         # 行为测试，不调用真实模型
npm run build                    # 类型检查与构建
npm run test:inbox               # 运行卡牌收件箱的 Electron 端到端演示
npm run test:desktop             # 运行文件巡检的 Electron 端到端演示
npm run check:codex              # 检查登录、连接与额度，不发起模型任务
npm run check:codex -- --analyze  # 对固定示例发起一次真实分析，消耗额度
npm run package:dir              # 生成 Windows 解压即用目录
npm run package                  # 生成 Windows 中文安装包与桌面快捷方式
npm run test:installer           # 安装、快捷方式、安装版启动与卸载测试
```

## 项目状态

当前公开的 Windows 安装包为 `v0.3.0` 预发布版。`main` 分支的源码版本为 `0.4.0`，尚未发布对应安装包；源码包含复查频率、每日调用次数上限、任务和报告恢复、证据原文匹配。更多文档格式、处理结果复核和更完整的连接恢复仍待完善。
