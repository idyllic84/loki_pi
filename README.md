# loki_pi

在 [Pi Coding Agent](https://pi.dev) 中使用企业 Microsoft 365 身份连接 Loki，直接使用 Loki 上的 Claude、GPT 等模型，以及配套的网页搜索与网页正文抓取能力。

## 使用前准备

- Windows 电脑，已登录企业 Microsoft 365 账号。
- 账号具备 Loki 服务访问权限。
- 已安装可用的 `pi` 命令（建议使用带内置 MCP 支持的版本）。

> 本扩展不是微软或 Pi 的官方产品。安装不会授予 Loki 访问权限；所有调用以你的企业身份发送，用量和数据处理受上游服务及组织政策约束。

## 第一步：安装扩展

推荐直接通过 Git 安装：

```powershell
pi install git:github.com/idyllic84/loki_pi
```

也可以先下载到本地再安装：

```powershell
git clone https://github.com/idyllic84/loki_pi.git
cd loki_pi
npm install
pi install .
```

可以通过以下命令查看已安装扩展：

```powershell
pi list
```

## 第二步：启动 Pi 并先登录

启动 Pi：

```powershell
pi
```

**先在 Pi 会话中执行：**

```text
/login
```

在登录列表中选择 **Microsoft Entra**，再按需求选择登录方式：

- **M365 Silent SSO**：直接使用本机已登录的企业账号静默认证，通常最省事。
- **Specify M365 account (UPN / email)**：手动输入要使用的企业邮箱。
- **Windows account picker**：打开 Windows 系统账号选择器切换或添加账号。

登录成功后，Pi 会自动拉取当前环境的实时模型列表，并在令牌过期前静默刷新。需要退出登录时，执行 `/logout` 并选择 **Microsoft Entra**。

## 第三步：用 `/model` 选择模型和推理强度

登录完成后，在 Pi 会话中输入：

```text
/model
```

搜索 `loki` 并选择需要的模型，例如 `loki/claude-opus-5.5`、`loki/claude-opus-5` 或 `loki/gpt-61-sol`。按 `Ctrl+S` 可将当前模型保存为默认模型。

调整思考/推理强度：

- 输入 `/thinking` 选择当前模型支持的档位；
- 或使用 `Shift+Tab` 循环切换推理强度。

下次启动时也可以直接在命令行指定：

```powershell
pi --model loki/claude-opus-5.5:high
```

模型列表始终从服务端实时获取，不内置固定模型清单；具体可选模型和推理档位以 `/model`、`/thinking` 显示为准。

## 其他常用功能

### 查看云端用量

```text
/loki-usage
```

查看当前计费周期已消耗的 `ai_credits`、估算美元金额、配额上限和重置时间。

### 切换服务环境

默认使用 **prod（生产环境）**，一般无需修改。

```text
/loki-endpoint
/loki-endpoint prod
/loki-endpoint msit
/loki-endpoint df
```

不带参数时会打开环境选择菜单。切换后会自动更新模型列表和网页工具连接，并将自定义环境保存到 `~/.pi/agent/models.json`。

### 网页搜索与阅读（MCP）

扩展会自动注册名为 **`loki-web`** 的 MCP 服务，并在会话中提供两个独立工具：

- `mcp__loki_web__web`：搜索网页标题、链接和日期。
- `mcp__loki_web__browse`：读取指定网页的正文内容（最多 20,000 字符）。

它们直接复用你的 Loki 登录态，不需要额外配置 API key。可在 Pi 会话中输入 `/mcp` 查看连接状态；若刚完成登录且服务尚未就绪，可在 `/mcp` 中重连或执行 `/reload`。

## 更新扩展

如果通过 Git 安装，可执行：

```powershell
pi update git:github.com/idyllic84/loki_pi
```

如果从本地目录安装，在该目录执行：

```powershell
git pull --ff-only
npm install
```

然后在 Pi 会话中执行 `/reload`，或重启 Pi。

## 常见问题

### `/model` 里看不到 Loki 模型

先确认已经完成 `/login` → `Microsoft Entra`，再执行 `/reload` 或重新打开 `/model`。另外请确认没有开启 `--offline` 或设置 `PI_OFFLINE`；离线模式下不会拉取 Loki 实时模型。

### 登录失败或请求报错

重新执行 `/login`，选择 **Windows account picker** 确认企业账号是否正确，并确认该账号具备当前 Loki 环境的访问权限。

### `/mcp` 里 `loki-web` 未连接

先完成 `/login`，然后在会话中打开 `/mcp` 重新连接，或执行 `/reload`。注意：在终端直接运行 `pi mcp list` 不会加载会话扩展，请进入 Pi 会话后用 `/mcp` 查看。

## 隐私与卸载

- 登录凭证由 Pi 保存在 `~/.pi/agent/auth.json`，环境配置保存在 `~/.pi/agent/models.json`，请勿公开或提交这些文件。
- 不要在提示词、搜索词或网页 URL 中发送未获授权的数据；抓取到的网页内容应视为不可信外部数据。
- 不要将 `/loki-endpoint` 指向不可信的自定义地址，否则对方会收到你的令牌和请求内容。

卸载命令：

```powershell
pi remove git:github.com/idyllic84/loki_pi
```

如果当初是本地路径安装，请将参数替换为安装时使用的路径。如需清除已保存的登录凭证，可在卸载前先在 Pi 中执行 `/logout`。
