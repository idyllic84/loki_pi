# loki_pi

面向 [Pi Coding Agent](https://pi.dev) 的 **Microsoft Entra (Loki LLM API) Model Provider 扩展**。

在 Pi 中通过 Windows WAM Broker 获取企业 M365 Entra Token 并直连 Loki LLM API，提供 **Claude (`/v1/messages`)** 与 **OpenAI (`/responses`)** 模型家族、实时模型目录同步、云端配额查询（`/loki-usage`）、多环境切换（`/loki-endpoint`）以及原生 WebGrounding MCP 搜索/网页抓取服务（`loki-web`）。

---

## 一、主要功能

- **Windows WAM SSO 认证**：通过 `@azure/msal-node` 与 `@azure/msal-node-extensions` 原生调用 Windows WAM Broker，支持静默 SSO、指定 UPN 登录与系统账号选择器，无控制台弹窗（`windowsHide: true`）。
- **纯实时模型发现（`GET /models`）**：启动、登录、`/reload` 或切换环境时实时拉取 `<endpoint>/models`，无静态内置模型清单，也不落盘缓存旧模型快照。
- **多环境热切换（`/loki-endpoint`）**：支持在会话中随时切换 `prod`、`msit`、`df` 或自定义 HTTPS 地址，并自动同步对应环境的模型列表与 WebGrounding MCP 地址。
- **实时云端配额查询（`/loki-usage`）**：实时请求 `GET /quota`（`X-Llm-Api-Version: 2026-09-28`），展示当前周期已消耗的 `ai_credits`、折算美元金额与周期重置时间。
- **内置 Loki WebGrounding MCP（`loki-web`）**：自动向 Pi 注册 Streamable HTTP MCP 服务（`<endpoint>/tools/web/mcp`），复用 `loki` Provider 的实时鉴权，直接向模型暴露 `mcp__loki_web__web`（网页搜索）与 `mcp__loki_web__browse`（网页正文抓取）两个工具。

---

## 二、安装与初始化

### 1. 环境要求

| 项目 | 说明 |
|---|---|
| 操作系统 | **Windows**（依赖 Windows WAM Broker 进行 SSO） |
| M365 登录态 | 本机已登录企业 M365 账号 |
| Pi Coding Agent | 已安装可用的 `pi` CLI（建议使用带内置 MCP 支持的版本） |

### 2. 安装方式

#### 方式一：通过 Git 直接安装（推荐）

```powershell
pi install git:github.com/idyllic84/loki_pi
```

#### 方式二：从本地目录安装

```powershell
git clone https://github.com/idyllic84/loki_pi.git
cd loki_pi
npm install
pi install .
```

验证安装状态：

```powershell
pi list
pi --list-models | findstr loki
```

### 3. 登录

在 Pi 交互会话中执行：

```text
/login  →  Sign in with an account  →  Microsoft Entra
```

支持三种认证模式：
- **M365 Silent SSO**：直接复用本机已登录账号静默获取 Token（通常无需弹窗）
- **Specify M365 account (UPN / email)**：手动输入账号邮箱
- **Windows account picker**：唤起 Windows 系统账号选择器

登录成功后，可通过 `/model` 搜索 `loki` 选择模型，或启动时指定 `pi --model loki/claude-opus-5.5`。

---

## 三、使用指南

### 1. 切换环境（`/loki-endpoint`）

默认环境为生产环境 `https://loki.delve.office.com/api/v1/llmapi`。可在 Pi 会话中直接执行：

```text
/loki-endpoint              # 弹出交互式菜单选择 Production / MSIT / Dogfood / Custom URL
/loki-endpoint prod         # 切换到生产环境 https://loki.delve.office.com/api/v1/llmapi
/loki-endpoint msit         # 切换到 MSIT 环境 https://msit.loki.delve.office.com/api/v1/llmapi
/loki-endpoint df           # 切换到 Dogfood 环境 https://df.loki.delve.office.com/api/v1/llmapi
/loki-endpoint https://...  # 切换到自定义 HTTPS 地址
```

设置会持久化到 `~/.pi/agent/models.json` 的 `providers.loki.baseUrl` 中，并立即刷新 `/models` 与 `loki-web` MCP 地址。

### 2. 查询云端配额与用量（`/loki-usage`）

```text
/loki-usage
```

实时输出当前计费周期的服务状态、已消耗 `ai_credits`（及折算美元估算）、额度上限与周期起止时间。

### 3. WebGrounding 联网搜索与网页抓取（`loki-web` MCP）

扩展加载后会自动注册 `loki-web` MCP 服务（可在会话中输入 `/mcp` 查看状态），模型可直接调用：
- `mcp__loki_web__web`：输入 `query`、`maxResults` (1–6)、`language`、`region`，返回最新网页标题、URL 与日期。
- `mcp__loki_web__browse`：输入 `url`、`maxLength` (1–20000)，抓取指定网页的纯文本/Markdown 正文。

---

## 四、测试

```powershell
npm test
```
