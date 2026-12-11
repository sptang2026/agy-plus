# AGY Plus — Google Antigravity 2.0 (AGY) macOS 增强插件

> **一句话定位**：**AGY Plus**（`sptang2026/agy-plus`，原 `AntiGravity2.0-zh`）是一款专为 **macOS** 打造的 **Google Antigravity 2.0 (AGY)** 零改包桌面增强插件，纯 Node.js 22+ 零外部依赖，集 **中英文实时无损汉化**、**模型额度与上下文双环监测 + 智能压缩提醒**、**AI 长文零遮挡逐段/划词与语音批注** 于一体。
>
> ## ⚠️ 仅限 macOS
> 本工具**只支持 macOS**（Apple Silicon 与 Intel 均可，Windows / Linux 不支持），纯 Node.js 22+ 零外部依赖，无需 `npm install`。
>
> 同时覆盖 **Antigravity 桌面版**（含 Swarm 子面板）与 **Antigravity IDE**（智能体侧边栏、独立设置页与 Swarm 面板）。
> IDE 顶部 VS Code 菜单栏配合微软官方简体中文语言包（`MS-CEINTL.vscode-language-pack-zh-hans`）即可实现全界面汉化。

全程**零改包、不触碰任何 App 本体文件**、保持 Google 原厂代码签名完好；继续使用原图标打开，自带 **Apple 液态玻璃中英一键切换胶囊**、**底栏额度与上下文双环微岛**、**AI 长文零遮挡批注面板** 与 **事件驱动免重启热更新**，三项增强功能均可在悬浮球菜单里按需独立开关。

---

## 核心功能速览

| 模块 | 解决什么问题 | 核心亮点 | 独立开关 |
|---|---|---|---|
| **中英文实时汉化** | Antigravity 2.0 / IDE 英文界面上手门槛高、官方更新后传统补丁失效 | 3,014 条核心词库 + 61 条 Swarm 词库 + 动态规则；悬浮球单击毫秒级无损切回中/英文；支持「选项名保留英文」与外部自定义词表 | ✅ 悬浮球单击切换 |
| **额度与上下文双环监测** | 不知道当前对话上下文用了多少、各模型 5 小时/每周剩余额度，或切换付费 Google AI Studio API Key 后看不清按 Token 花了多少钱 | 桌面版底栏液态玻璃双环微岛实时展示上下文占比与谷歌剩余额度（自动识别本地 Google AI Studio API Key 与订阅额度并无缝切换视图，API 模式下右环显示今日预估花费）；单击无晃动展开总览卡，查看 Token 构成、缓存命中率、API 本对话/今日/本月估算花费、Google 项目月度支出上限直达入口与本地标红预警、各池重置倒计时；75% / 90% 智能提醒一键填入 `/compact` | ✅ 悬浮球菜单勾选 |
| **AI 长文零遮挡批注** | AI 长回复难以逐段反馈、手动复制整段既费劲又浪费上下文 Token | 单击任意段落或划选句子在右侧弹出独立批注窗，不遮挡原文；支持原生语音连录不串底框、粘贴/拖入/上传图片与文件；默认「精简定位」仅带极短首尾锚点（省 80%+ 上下文）并支持 `精简定位 / 仅发批注 / 完整原文` 逐条切换 | ✅ 悬浮球菜单勾选 |
| **零改包自愈守护** | 改包破坏签名导致 macOS 报「已损坏」、官方升级后需重打补丁 | 不改 `app.asar` / `Info.plist`，保原厂签名与原图标；事件驱动热更新，官方自动更新后自动恢复生效 | ✅ 开机自启守护 |

---

## 详细特色

1. **零改包、原签名完好**：全程不修改 `app.asar` / `Info.plist` / `workbench.html`，保持原厂代码签名，从结构上消除「已损坏 / 打不开」风险。
2. **Apple 风格液态水滴玻璃中英一键切换胶囊（`[ 中 | EN ]`）**：
   - 窗口右下角常驻可拖拽的高透水滴液态玻璃双段滑块（Chromium 原生 SVG 边缘透镜折射 + 细腻银灰玻璃描边，浅/深色主题自动适配），**拖到桌面版底栏额度胶囊旁会自动磁吸停靠对齐，再次往外拖拽即可丝滑脱扣恢复悬浮**；
   - **单击**通过 `WeakMap` 毫秒级无损切回原版英文或中文，绝不覆写 App 后续动态更新的文本，并同步联动 Swarm 子面板；
   - **右键或双击**弹出 macOS 风格液态玻璃菜单 + iOS 原生滑动开关，可一键开关「**选项名保留英文**」（中文界面下保留 `Auto / Turbo / Extra High / XHigh / High / Medium / Low / Request Review` 等选项名）、「**显示额度与上下文胶囊**」与「**启用长文批注**」。
3. **桌面版 AI 长文零遮挡批注（逐段/划词批注 + 原生语音 + 图片附件 + 空框直发）**：
   - **单击秒弹、零遮挡**：在 Antigravity 桌面版聊天区，单击 AI 回复任意段落/列表项（含段尾留白与段间间隙，或划选任意片段），即在窗口右侧滑出 **iOS 26 液态玻璃浅银灰磨砂侧面批注面板**（打开后需手动点「完成 / ✕」或按 `Esc` 才收起，期间可自由拖动复制正文不跳动、不误关；直接点下一段自动保存并无缝切换，收起后在段落正下方展示暖砂色批注微条）；
   - **原生语音批注 + 图片/文件附件 + 自动暂存**：批注面板自带麦克风按钮，直接桥接 Antigravity 原生流式语音实时转写到当前批注框且不污染底部主框草稿（支持连续多条语音批注）；支持点击、粘贴（`Cmd+V`）或拖入图片与常规文件，发图时仅单次交接给主输入框绝不重复消耗图片 Token；内置清空、撤销与删除按钮，按会话本机自动保存；
   - **高省流「精简定位」+ 对话气泡清爽展示**：发给 AI 时默认采用「精简定位」（仅带前 12 字 + `…` + 后 10 字极短锚点），大幅减少上下文 Token 消耗同时精准对齐段落；用户消息气泡中自动折叠定位模板，只展示清爽批注正文（点 `📍 精简定位` 可随时展开）；支持全局与单条独立切换 `精简定位 / 仅发批注 / 完整原文`，底栏空框时也可直接点发送或按 `Enter` 提交。
4. **桌面版底栏液态玻璃极简岛（谷歌额度 / API 花费监控 + 上下文监控 + 智能压缩提醒）**：
   - 在 Antigravity 桌面版输入框底栏嵌入同源 Apple 液态玻璃双环微岛，常驻显示**当前上下文占比**与**谷歌剩余额度**；自动识别开启本地 Google AI Studio API Key (BYOK) 模式后，右环切换为实时显示**今日预估 API 花费**；
   - **单击胶囊**立刻无晃动展开双列液态玻璃总览卡（点击空白处或按 `Esc` 收起），查看上下文已用/上限、新输入/缓存读取/回复输出/深度思考 Token、缓存命中率，以及各额度池的 **5 小时 / 每周余量与重置倒计时**；API Key 模式下自动切换为 **Google AI Studio API 面板**（今日/本月/本对话估算花费、一键跳转 Google 项目月度支出上限页、同步本地标红预警进度条），切回谷歌订阅额度时自动恢复原订阅面板；
   - **智能压缩上下文提醒**：当前对话上下文跨过 **75%**（温和）或 **90%**（临界）且空闲待输入时，自动弹出液态玻璃轻提醒，支持**一键填入 `/compact`**（仅填入不擅自发送）与**本轮不再提醒**；
   - 全程纯本机只读采集、复用现有后台通道静默推送、零新增本地端口、无需重新登录账号（本机上下文与 API 花费统计依赖 Node.js 22.13+ 内置 `node:sqlite`）。
5. **事件驱动 CDP + 免重启热更新 + 四层安全边界**：
   - 基于浏览器级 WebSocket `Target.setDiscoverTargets` 事件驱动注入，新窗口与面板毫秒级生效；
   - 词库更新或修改 `custom-translations.txt` 后，守护进程通过 SHA256 内容指纹自动卸载旧版并热刷新，无需重启 App；
   - 严格校验端口进程归属、回环 WebSocket 地址、页面 Origin 白名单、Swarm `plugin://` 协议与 IDE Agent 父进程派生链。
6. **全场景深度覆盖（主词库 3,014 条 + Swarm 61 条 + 动态规则）**：
   - **主工作台与侧边栏**：新建对话、自动化（完整消除 React 多文本节点拆段中英混排）、自定义、项目、历史记录、打开 IDE、终端与控制栏；
   - **模型选择器**：全部模型悬停提示、编排器分流说明、下线倒计时日期、`即将下线` / `提醒` / `新` 徽章与推理档位；
   - **用量与额度面板**：5 小时 / 每周额度进度、重置倒计时（如 `6d 23h 后重置`，保留 `d / h / m` 与阿拉伯数字）与额度不足提醒；
   - **运行位置与远程菜单**：本机 / 远程切换、本地运行 / 云端环境说明、本地克隆与 SSH 主机连接；
   - **全部设置与审批**：常规、外观、环境（Environment）、账户、权限预设、沙盒规则、终端自动执行、浏览器 JS 策略、通知、快捷键、权限审批弹窗与插件/技能市场；
   - **子面板与双产品**：桌面版 **Swarm** 独立 `plugin://` 子面板；**Antigravity IDE** 主窗口、Jetski Agent 侧边栏、独立设置页与 Swarm 面板。
7. **克制统一的翻译口径（同区域绝不中英混排）**：
   - 专有名词与标识符一律保留英文：模型名（Gemini 4 Neon / Carbon / Argon / Hydrogen、Claude Opus / Sonnet、GPT-OSS、Orchestrator）、产品/套餐名（Antigravity、Google AI Pro / Ultra、Swarm）、skill 名称、技术缩写（Token / MCP / URL / CLI / JSON / SSH）、紧凑时间单位（`d / h / m`）、开屏问候语、项目/对话/分支名、代码块与下拉框官方默认项。
8. **外部自定义词表 + 模块化工程测试**：
   - 根目录放置 `custom-translations.txt` 即可覆盖译文或强制保留指定英文词，无需改源码；
   - 词库按模块拆分为 `src/dict/*.json`，内置词库体检（查重、控制字符与 `Allow / Deny` 权限极性反转拦截）及 94 项 Node 22 原生回归测试。

---

## ⚠️ 冷启动“闪退重开”为什么正常？（macOS 不可能三角）

安装后，**每次冷启动点原图标打开 Antigravity / Antigravity IDE 时，App 会在 3~10 秒内自动关闭并重新打开一次**——这是**完全正常的自愈行为**，请勿手动杀进程或重复运行安装脚本。

背后是 macOS 桌面应用无侵入增强的 **「不可能三角」**（三项最多同时满足两项）：

| 目标 | 含义 | 本工具默认选择 |
|---|---|---|
| ① **零改包保签名** | 不改动 App 内部文件，永远不会出现「已损坏 / 打不开」 | ✅ 坚持 |
| ② **继续点原图标** | 保留原有 Dock / 应用程序图标，不多建一个“中文版”图标 | ✅ 坚持 |
| ③ **冷启动零闪退重开** | 第一次点开进程就自带调试端口，完全不重开 | ⏭️ 为保 ①② 主动让渡 |

- **原因**：原图标启动时 macOS 不会附带 `--remote-debugging-port` 参数；要做到不改 App 文件（保签名），守护进程只能在检测到无参启动后优雅退出它、再带 `--remote-debugging-port=0` 重新拉起并注入增强插件。
- **附带好处**：Antigravity 官方自动更新覆盖 App 后，这套自愈机制会自动恢复中文与增强功能，无需重新打补丁。
- **关于“不闪退”的取舍**：在不改 App 的前提下，若要实现冷启动零重开，唯一方式是放弃 ②、额外新建一个独立的包装启动图标（直接带参数拉起原 App，数据与项目记忆完全共用）。本项目当前默认优先保持桌面干净（不增加多余图标）。

---

## 常用命令速查

| 想做什么 | 命令 | 或双击 |
|---|---|---|
| 安装插件 | `./mac/install.sh` | `一键汉化.command` |
| 更新插件 | `./mac/update.sh` | `一键更新.command` |
| 还原 / 卸载 | `./mac/uninstall.sh` | `一键卸载.command` |
| 查看运行状态（只读） | `node mac/bin/antigravity-zh-patch.js --status` | — |
| 检查后台服务 | `launchctl list \| grep zhpatch` | — |

---

## 环境要求与安装

- **系统**：macOS 13 或更高
- **运行环境**：Node.js **22 或更高**（零第三方依赖，无需 `npm install`）
- **应用**：已安装 `Antigravity.app` 或 `Antigravity IDE.app`（至少其一）

### 方式一：命令行一键安装

```bash
cd ~
git clone https://github.com/sptang2026/agy-plus.git
cd agy-plus
chmod +x mac/install.sh 一键汉化.command 一键更新.command 一键卸载.command
./mac/install.sh
```

> ⚠️ 请克隆到用户主目录下的固定位置（不要放在 `/tmp`），开机自启服务会直接引用该目录。
> 💡 原仓库 `AntiGravity2.0-zh` 已更名为 `agy-plus`，旧链接会自动跳转，老用户直接在原目录运行 `./mac/update.sh` 即可无痛升级。

### 方式二：双击安装

下载或克隆仓库后双击 **`一键汉化.command`**（如系统提示「来自身份不明的开发者」，右键 → 打开）。

### 方式三：让 AI Agent 帮你安装

把仓库地址发给任意 Agent（Claude Code / Codex / Cursor / Antigravity 内置 Agent 等）：

> 帮我安装 https://github.com/sptang2026/agy-plus ，按仓库里的 `AGENTS.md` 执行即可。注意安装后 App 会自动带调试端口重启一次，属正常现象。

---

## 自定义翻译名单

复制示例文件并收紧写权限（安全校验要求属主为当前用户且不可被其他用户写入）：

```bash
cp custom-translations.example.txt custom-translations.txt
chmod 600 custom-translations.txt
```

```text
# 只写英文：强制保留英文原文
Request Review

# 英文 = 译文：覆盖内置译文
Turbo = 极速模式
```

保存后数秒内通过内容指纹自动热更新生效，免重启 App。

---

## 常见问题（FAQ）

**Q：AGY Plus（`agy-plus`）具体包含哪些功能？可以只开其中一项吗？**
A：包含三大模块：① Antigravity 桌面版与 IDE 的中英文实时无损汉化；② 桌面版底栏谷歌模型额度与上下文双环监测 + 75%/90% 智能压缩提醒；③ AI 长文零遮挡逐段/划词批注（支持原生语音输入与图片/文件附件）。三项能力共用同一套后台通道，右键或双击右下角悬浮球即可分别开关「中文界面」「额度与上下文胶囊」「长文批注」。

**Q：使用 AI 长文批注会大幅增加上下文 Token 或重复上传图片吗？**
A：不会。默认「精简定位」只提取段落首尾约 23 个字作为定位锚点，也可一键切为「仅发批注」彻底零额外文字；批注里的图片仅在本机预览，点击发送时才单次交接给主输入框并带重试去重守卫，模型只会收到 1 张图片。

**Q：会修改 Antigravity 安装包或破坏原厂签名吗？官方升级后需要重装吗？**
A：不会修改 `/Applications/Antigravity.app` 或 `Antigravity IDE.app` 里的任何文件，Google 原厂签名完好；官方自动升级后，后台自愈守护会自动重新注入，无需重装。

**Q：支持查看哪些额度和上下文数据？安全吗？**
A：支持实时查看当前会话上下文占比、已用/上限、缓存命中率、Token 构成，以及各模型池的 5 小时与每周剩余额度及重置倒计时；开启本地 Google AI Studio API Key 模式后，还可离线按官方公开费率统计本对话/今日/本月的 API Token 与预估花费，支持一键跳转 Google AI Studio 官方 Spend 页设置项目月度支出上限并同步本地标红预警（切回订阅额度时自动恢复原视图）。全程纯本机只读采集，绝不读取任何 API Key 密钥，调试端口仅监听本机回环 `127.0.0.1`，不对外网开放、不上传任何账号凭据。

---

## 目录结构与开发测试

```text
agy-plus/
├── 一键汉化.command / 一键更新.command / 一键卸载.command
├── custom-translations.example.txt
├── src/
│   ├── dict/        # 模块化词库（common / settings / chat-agent / marketplace / ide / swarm）
│   ├── runtime/     # 前端引擎、动态规则、液态玻璃切换胶囊、桌面版底栏额度/上下文极简岛、AI 长文批注器、Swarm 子帧引擎
│   └── daemon/      # 事件驱动 CDP 守护、双 App 探测、本机只读额度与上下文采集、安全边界校验、自定义词表加载
├── tools/           # build.mjs（构建与 --check 同步校验）、lint-dict.mjs（词库体检）
├── tests/           # Node 22 原生回归测试（node --test，94 项）
└── mac/             # install.sh / update.sh / uninstall.sh / LaunchAgent / 生成产物
```

```bash
node tools/lint-dict.mjs          # 词库体检（重复项、空译文、权限极性反转拦截）
node tools/build.mjs              # 编译生成 mac/bin/overlays.generated.mjs
node tools/build.mjs --check      # 校验产物与 src/ 源码完全同步
node --test tests/*.test.mjs      # 运行全套回归测试
```

---

## 排错

| 现象 | 说明与处理 |
|---|---|
| 打开后 3~10 秒自动关掉又重开 | **正常现象**（见上方「不可能三角」说明）：自愈守护进程带 `--remote-debugging-port=0` 重拉 App 注入增强插件 |
| 超过 10 秒仍未生效 | 运行 `node mac/bin/antigravity-zh-patch.js --status` 查看进程与 CDP 端口，再查 `mac/logs/zhpatch.err.log` |
| IDE 顶部菜单仍是英文 | 在 IDE 扩展商店安装微软官方 `MS-CEINTL.vscode-language-pack-zh-hans`，并在命令面板运行 `Configure Display Language` 切换中文 |
| 自定义词表未生效 | 确认已执行 `chmod 600 custom-translations.txt`，并查看 `mac/logs/zhpatch.err.log` |
| 终端 `agy` CLI 仍是英文 | `agy` 为原生 Mach-O 终端二进制，本工具仅覆盖桌面版与 IDE 图形界面 |

## 安全与许可

- 调试端口仅绑定本机回环 `127.0.0.1` 动态空闲端口（`--remote-debugging-port=0`），不对外网开放。
- 早期桌面版词库基线参考社区项目 [kdczyz/antigravity-chinese](https://github.com/kdczyz/antigravity-chinese)（MIT 协议）；桌面版本机额度与对话数据库字段协议参考社区项目 [Lumidarin/agy-capsule](https://github.com/Lumidarin/agy-capsule) 与 [wycocoyu/agy-context-dashboard](https://github.com/wycocoyu/agy-context-dashboard)（均为 MIT 协议），具体采集模块、Apple 液态玻璃界面与 AI 长文批注器均为本项目独立重写实现。
- 本项目采用 MIT 协议开源，详见 [LICENSE](./LICENSE)；非官方项目，与 Google 无关。
