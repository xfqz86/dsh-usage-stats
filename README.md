# dsh-usage-stats — DSH 用量统计插件

DSH 的 Web 用量统计插件，按模型、会话、日期三个维度统计 token 用量与调用次数，挂载于侧边栏底部展示今日用量，点击打开详情面板。

[![Powered by DSH](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
[![NPM Downloads](https://img.shields.io/npm/d18m/%40xfqz86%2Fdsh-usage-stats?style=flat-square&logo=npm&logoColor=white&label=NPM%20%E4%B8%8B%E8%BD%BD%E9%87%8F)](https://www.npmjs.com/package/@xfqz86/dsh-usage-stats)
[![GitHub Downloads](https://img.shields.io/github/downloads/xfqz86/dsh-usage-stats/xfqz86-dsh-usage-stats.tgz?displayAssetName=false&style=flat-square&logo=github&logoColor=white&label=GitHub%20%E4%B8%8B%E8%BD%BD%E9%87%8F)](https://github.com/xfqz86/dsh-usage-stats/releases/latest/)
[![GitHub stars](https://img.shields.io/github/stars/xfqz86/dsh-usage-stats)](https://github.com/xfqz86/dsh-usage-stats)
[![License](https://img.shields.io/github/license/xfqz86/dsh-usage-stats?style=flat-square&logoColor=white)](https://github.com/xfqz86/dsh-usage-stats/blob/main/LICENSE)

## 功能

- **用量统计**：侧边栏底部常驻今日用量，点开面板可看概览，并按日期、会话、模型查看 token 用量与调用次数，支持下钻查看明细
- **额度监控**：展示 DeepSeek 余额，以及 OpenCode Go、Z.ai 的额度
- **模型统计重定向**：把某个模型的用量归入另一个模型
- **模型速度**：输入区实时显示当前会话的首字延迟（TTFT）与输出速度（ATPS），也可在会话面板中显示每次调用的速度图表
- **会话提示音**：会话完成、需要你审批、回答或确认计划、目标受阻或出错时播放提示音
- **会话 ID 复制**：一键复制当前会话 ID

## 界面截图

侧边栏底部：

[![Sidebar_footer](https://raw.githubusercontent.com/xfqz86/dsh-usage-stats/main/docs/screenshot/processed/footer-wide.png)](https://raw.githubusercontent.com/xfqz86/dsh-usage-stats/main/docs/screenshot/footer.png)

| [![Overview](https://raw.githubusercontent.com/xfqz86/dsh-usage-stats/main/docs/screenshot/processed/01-overview.png)](https://raw.githubusercontent.com/xfqz86/dsh-usage-stats/main/docs/screenshot/01-overview.png) | [![Dates](https://raw.githubusercontent.com/xfqz86/dsh-usage-stats/main/docs/screenshot/processed/02-dates.png)](https://raw.githubusercontent.com/xfqz86/dsh-usage-stats/main/docs/screenshot/02-dates.png) | [![Sessions](https://raw.githubusercontent.com/xfqz86/dsh-usage-stats/main/docs/screenshot/processed/03-sessions.png)](https://raw.githubusercontent.com/xfqz86/dsh-usage-stats/main/docs/screenshot/03-sessions.png) | [![Models](https://raw.githubusercontent.com/xfqz86/dsh-usage-stats/main/docs/screenshot/processed/04-models.png)](https://raw.githubusercontent.com/xfqz86/dsh-usage-stats/main/docs/screenshot/04-models.png) | [![Settings](https://raw.githubusercontent.com/xfqz86/dsh-usage-stats/main/docs/screenshot/processed/05-settings.png)](https://raw.githubusercontent.com/xfqz86/dsh-usage-stats/main/docs/screenshot/05-settings.png) |
| :---: | :---: | :---: | :---: | :---: |
| *概览* | *日期* | *会话* | *模型* | *设置* |

## 安装与卸载

### 在 DeepSeek Harness 网页版或桌面版中安装

点开 **添加插件** 弹窗，在「输入插件的包名、GitHub 仓库地址或本地目录路径」下方的输入框中填写 `@xfqz86/dsh-usage-stats`，然后点击 **安装**：

![Add_plugin_wizard](https://raw.githubusercontent.com/xfqz86/dsh-usage-stats/main/docs/screenshot/install-help.png)

你也可以填入 `github:xfqz86/dsh-usage-stats#release`，来体验最新代码（可能包含未开发完成的功能）。

---

### 使用 `dsh` CLI 安装

```bash
# 安装最新发行版
dsh plugin --profile web add @xfqz86/dsh-usage-stats
```

```bash
# 安装最新代码版本（可能包含未开发完成的功能）
dsh plugin --profile web add github:xfqz86/dsh-usage-stats#release
```

---

### 更新插件

```sh
dsh plugin --profile web update @xfqz86/dsh-usage-stats
```

更新后重启一次 DSH 生效。

也可以打开面板的「关于」页点「检查更新」：发现新版本会直接提示，点开能看到这一版的更新说明。npm 安装的版本可直接点「立即升级」在后台装上新版，装好后重启一次 DSH 生效；用 `link:`、`github:` 等方式安装的版本不支持后台升级（弹窗里只提示手动更新），请用上面的命令行更新。

---

### 本地开发

```bash
git clone https://github.com/xfqz86/dsh-usage-stats.git
cd dsh-usage-stats
pnpm install --frozen-lockfile
pnpm build
dsh plugin --profile web add "link:$(pwd)"
# 后续改动后重新 pnpm build，浏览器刷新即可；服务端改动需重启 dsh
```

### 卸载

```bash
dsh plugin --profile web remove @xfqz86/dsh-usage-stats
```

## 设置

设置位于详情面板的设置 Tab，保存在 DSH 该 profile 的配置文件 `$DSH_HOME/profiles/<profile>/cordis.patch.yml`（`$DSH_HOME` 未设置的情况下默认为 `~/.dsh`）的 `usage-stats` 条目里。配置文件只写改过的字段。

设置 Tab 可改：三项额度监控的开关、是否在侧边栏展示、抓取间隔（最短 3 分钟），会话 ID 显示开关与显示位置，输入区模型速度读数开关，会话面板模型速度图表开关，会话声音（六类场景 × 主 Agent / 子代理两套配置，每类可选声音与 0–300% 音量），以及模型统计重定向规则。

会话 ID 默认显示在会话标题旁；基座带会话面板时，设置 Tab 的「会话」组会出现「显示位置」，可改到会话面板的「环境」分组。旧版 dsh 没有会话面板时不提供该选项，会话 ID 仍按标题栏显示。

模型速度除了输入区的读数与详情卡，还可以在支持会话面板的 dsh 上打开设置 Tab 的「在会话面板显示模型速度图表」（默认开启），在会话面板的「模型速度」分栏常驻显示本会话每次调用的 TTFT 折线与 ATPS 柱状图，悬停任意一列可看该次调用的读数。图例在 TTFT、ATPS 后直接显示整个会话的平均值，鼠标移上或键盘聚焦图例项可看指标含义与平均、最近、最小、最大；没有已完成调用时该分栏不显示。旧版 dsh 没有会话面板时不提供这个开关和分栏。

会话声音在设置 Tab 的「会话」组里展开：主 Agent 与子代理各六个场景——完成、审批、提问、计划评审、目标受阻、失败，每类点一下音色即可试听。声音在浏览器里实时合成（也可选本地音频文件，存在本浏览器），不联网、不占空间；开关、音色与音量跟其它设置一起存在 profile 配置里，换浏览器保持一致，本地音频文件只属于选它的那台浏览器。

设置 Tab 的「配置迁移」折叠区可以把当前偏好导出成一串文本，在别的机器、别的 profile 的设置 Tab 里粘贴导入即可恢复，适合备份与两台机器对齐；分组、时间范围与折叠状态这类浏览习惯不进配置串（格式与导入规则见 `docs/API.md` §5.1）。

设置 Tab 底部的「账本操作」折叠区为清零与重建，需二次确认：清零把统计归零且不重扫历史（历史不会再回填），重建会重扫全部历史会话日志；扫描历史会话期间（面板顶部显示“扫描中…”）两项置灰不可点，等扫描结束自动恢复。

需展示额度时，在 DSH 凭据中心配置对应 Key：

- DeepSeek：`DEEPSEEK_API_KEY`
- OpenCode Go：`OPENCODE_GO_API_KEY`
- Z.ai：`ZAI_CODING_CN_API_KEY`

额度卡片会显示三种提示：未配置 Key、未订阅（仅 OpenCode Go 与 Z.ai，已配 Key 但未开通订阅；DeepSeek 余额没有这一态）、查询失败（稍后自动重试）。

凭据名完整清单与取用顺序见 `docs/API.md` §3。

## 数据存储

账本位于 `$DSH_HOME/storages/dsh-usage-stats/ledger.sqlite`：用量数据只存在本机这一份账本里，可自行备份；历史会话导入与增量更新机制见 `docs/ARCHITECTURE.md`。

「关于」页的检查更新只向 npm registry 查询最新版本、向 GitHub 读取这一版的更新说明，不上传用量、会话内容或任何账号信息；npm 安装的版本才会显示「立即升级」按钮，点它由 DSH 的插件安装链路下载新版，同样不涉及用量数据。

## 开发者

- 工程规范见 `AGENTS.md`
- 架构、数据流与统计口径见 `docs/ARCHITECTURE.md`
- 风格经验（lint 之外的统一约定）见 `docs/STYLE.md`
- 接口协议见 `docs/API.md`
- 模块结构见 `docs/STRUCTURE.md`，由 `pnpm tree` 生成
- 发布流程见 `.agents/skills/release/SKILL.md`（发版技能，可直接加载执行）
- 更新日志见 `CHANGELOG.md`，每次发版同步记录功能更新与 Bug 修复

## License

MIT
