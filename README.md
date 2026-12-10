# 灵犀智能助手（Lingxi）

本地优先的文档问答与编码工作台。支持本地 Ollama 模型与云端大模型，具备知识库 RAG、联网检索、MCP 工具调用，以及"工作档"下的编码闭环（规划 → 确认 → 落盘 → 测试 → 自修复）。

## 功能特性

- **本地优先**：默认使用本机 Ollama 模型，数据存本地，隐私可控
- **双模型通道**：本地 Ollama + 云端 API（DeepSeek 等 OpenAI 兼容接口），可随时切换
- **知识库 RAG**：支持 PDF / Word / Excel / PPT / 文本等格式，向量检索 + 关键词兜底
- **联网检索**：自动判断是否需要联网，聚合多来源资料
- **MCP 工具**：可接入 MCP 服务扩展能力（天气、数据库、Playwright 等）
- **编码闭环**：工作档下逐步确认需求与计划、勾选要执行的任务，逐个编码+测试，全程可见
- **定时任务**：支持"每天固定时间"和"每隔 N 分钟"两种节奏
- **桌面应用**：基于 Electron，可打包为 Windows / macOS 安装包

## 快速开始

### 环境要求

- Node.js 18+（推荐 20+）
- 可选：Ollama（使用本地模型时需要）
- 可选：Python 3（文档解析增强时需要）

### 运行

```bash
# 安装依赖
npm install

# 启动本地服务（默认 8080 端口）
npm start
```

启动后访问 <http://localhost:8080>。

如需更换端口：

```bash
PORT=8090 node server.js
```

### 桌面模式

```bash
npm run desktop
```

### 配置

首次运行会在 `data/` 目录生成 `config.json`（不会提交到仓库）。可参考 [`data/config.example.json`](data/config.example.json) 了解配置项。

使用云端模型时，请在设置中填写自己的 API Key，或编辑 `data/config.json` 中的 `cloud.apiKey`。

> **安全提示**：`data/` 目录包含 API Key 与对话历史，已加入 `.gitignore`，请勿将其提交到公开仓库。

## 工作模式：渐进式编码闭环

在**工作档**（mode=work）+ **先确认**（freedom=plan）下描述一个编码需求，会进入一套逐步确认、全程可见的编码闭环：

```
确认需求 → 规划任务 → 勾选任务 → 逐个编码+测试 → 整体交付
```

1. **需求确认**：先梳理任务单（目标 / 技术栈 / 形态 / 验收标准）给你过目，确认无误后才规划。
2. **规划任务**：生成分步任务计划（如：搭骨架 → 实现核心 → 补测试 → 四层自测），显示"共 N 步、可选 M 步"。
3. **勾选任务**：每步带复选框，默认全选；收尾的"整体测试"任务固定执行、不可取消。可以只挑其中几步执行。
4. **逐个编码 + 测试**：确认后按任务顺序执行，每步完成后立即跑四层测试（静态检查 / 单元 / 集成 / 冒烟），通过才进入下一步；失败会自动自修复（最多 3 轮），修不回就阻断，不会假装成功。
5. **整体交付**：所有选中任务通过后统一交付，可查看落盘文件、预览网页、回滚到基线。

**全程可见**：编码面板顶部有进度条和"第 N/M 步"提示，任务列表逐行显示状态——

| 状态 | 显示 |
|---|---|
| 待执行 | 空心圆圈 · 灰字 |
| 编码中 / 测试中 | 实心强调色圆圈 |
| ✓ 通过 | 绿色底 + 打勾圆圈 + chip 标签 |
| ✗ 失败 / 阻断 | 实心红色圆圈 |

> 提示：也可用「直接执行」（freedom=auto）跳过两道确认闸门一次跑完；「仅预览」（readonly）只出计划和 Diff、不落盘。

## 技术栈

- 后端：Node.js + Express
- 前端：原生 HTML / CSS / JavaScript
- 桌面：Electron + electron-builder
- 本地模型：Ollama
- 扩展：Model Context Protocol (MCP)

## 项目结构

```
├── server.js           # 后端服务与 API
├── app.js              # 前端交互逻辑
├── index.html          # 页面结构
├── styles.css          # 样式
├── lib/                # 核心模块（agent / coding / rag / cloud 等）
├── electron/           # Electron 桌面壳
├── scripts/            # 构建与打包脚本
├── tests/              # 单元测试与 E2E
├── assets/             # 静态资源
└── data/               # 运行时数据（不入库）
```

## 测试

```bash
node --test tests/*.test.js
```

## 维护者：推送更新到 GitHub

如果所在环境无法直连 `github.com`（git push 报 502 / CONNECT tunnel failed），但 `api.github.com` 可达，可使用随仓库提供的 API 推送脚本：

```bash
# 先在本地正常 git commit，然后：
node scripts/push-to-github.js "v0.8.0 新增功能说明"
```

脚本通过 GitHub REST API 推送，自动复用远端未变更文件，只上传改动；凭据取自本机已登录的 GitHub（git credential manager）。正常情况下直接用 `git push` 即可。

## 许可证

MIT License
