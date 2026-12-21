# dsh-tencent-model-sync

[![license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

**让 DeepSeek Harness Desktop 的腾讯 TokenHub 渠道自动跟上官方模型列表。**

这个 DSH 插件在后台定时读取腾讯 TokenHub（`https://tokenhub.tencentmaas.com/plan/v3/models`）的模型目录，只保留支持工具调用的模型，并把结果完整同步到当前 DSH Desktop profile 的 `llm-pi-ai.config.providers.tencent.models`。新模型上架后无需手动编辑 `cordis.patch.yml`。

> English: `dsh-tencent-model-sync` is a DeepSeek Harness Desktop plugin that periodically syncs the Tencent TokenHub model catalog into the `tencent` provider of the desktop profile. Only tool-capable models are included. It targets DSH `>=0.3.0-0 <0.4.0-0` and Node.js `>=22`.

## 功能

- **定时同步**：插件加载约 10 秒后首次同步，之后每 6 小时一次；同一时刻只运行一个同步任务。
- **完整同步**：新增模型、更新已有模型的元数据（上下文长度、输入模态、推理档位）、移除 API 中已下架的模型。
- **工具调用过滤**：仅收录 `supportsToolCall === true` 的模型，与 DSH 的模型目录选择一致。
- **关闭思考（`off`）探测**：对支持推理的新模型发送一次极小的 `thinking: { type: "disabled" }` 请求，确认是否支持关闭思考；结果缓存在状态文件中，已探测的模型不重复探测。
- **安全写入**：只替换 `llm-pi-ai` 这一条里的 `providers.tencent.models`，保留其它 patch 行、其它 provider 与注释；先备份再原子替换；网络失败或配置结构异常时不改配置。
- **防误删**：拒绝把模型数缩减一半以上，也拒绝移除 `agent-default-model` 正在引用的模型。

## 环境要求

| 项目 | 要求 |
|---|---|
| DSH | **Desktop 版**，`engines.dsh` 为 `>=0.3.0-0 <0.4.0-0`（在 DSH Desktop 0.3.0-rc.4 上开发与验证） |
| Node.js | `>=22`（DSH Desktop 自带运行时，一般无需另装） |
| 平台 | Windows / macOS / Linux |
| 凭据 | 已在 DSH 中配置 `TENCENT_API_KEY`（腾讯 TokenHub API Key） |

**使用前**，你的 DSH Desktop profile 里需要已经存在 `llm-pi-ai` 的 `providers.tencent` 配置。推荐先在 DSH 的 **设置 → 模型** 中添加「腾讯 TokenHub」provider（API 地址 `https://tokenhub.tencentmaas.com/plan/v3`，API Key 引用 `TENCENT_API_KEY`）并填入 API Key；插件只更新它的 `models` 数组，不会新建 provider，也不会碰 API Key。当前版本仅面向 Desktop profile（`$DSH_HOME/profiles/desktop/cordis.patch.yml`，`$DSH_HOME` 缺省为 `~/.dsh`），不适用于 Web profile。

## 安装

在 DSH Desktop 的插件市场搜索 `dsh-tencent-model-sync` 一键安装。市场条目可以使用 npm 包或 GitHub Release 的预构建 `.tgz`。

也可以从 GitHub Release 手动安装预构建包（无需本地构建）：

```sh
dsh plugin --profile desktop add \
  https://github.com/The-five-stooges/dsh-tencent-model-sync/releases/download/v0.1.0/dsh-tencent-model-sync-0.1.0.tgz
```

发布到 npm 后还可以直接执行：

```sh
dsh plugin --profile desktop add dsh-tencent-model-sync
```

安装后插件随 profile 重载生效。也可以先把本仓库克隆到本地后以目录方式研究与测试。

## 使用与验证

安装插件并确认 DSH Desktop 正在运行后，等待约 10 秒，然后查看：

- 日志：`~/.dsh/logs/tencent-model-sync.log`

  ```text
  [2026-12-21T09:02:32.437Z] ok changed=false added=[] removed=[] updated=[] models=26
  ```

- 状态：`~/.dsh/tencent-model-sync/state.json`（`ok`、`lastOkAt`、`modelCount`、`added/updated/removed`、`offSupport` 缓存）
- 配置：`~/.dsh/profiles/desktop/cordis.patch.yml` 中 `llm-pi-ai` 条目的 `config.providers.tencent.models`

手动预览（不写配置、不写状态和日志）：

```sh
cd ~/.dsh/profiles/desktop/node_modules/dsh-tencent-model-sync
node lib/cli.js --dry-run
```

输出 JSON 报告，字段包括 `ok`、`changed`、`added`、`removed`、`updated`、`modelCount`。`node lib/cli.js`（不带 `--dry-run`）会执行一次真实同步并更新状态/日志。

## 同步规则

1. 从 `$DSH_HOME/.credentials.yaml` 的 `refs.TENCENT_API_KEY` 读取 Key。
2. `GET https://tokenhub.tencentmaas.com/plan/v3/models`（`Authorization: Bearer <key>`）；要求返回非空 `data` 数组。
3. 仅保留 `supportsToolCall === true` 的模型。写入字段：
   - `id`、`name` 来自 API；
   - `contextWindow = max(context_length, max_input_tokens)`（缺省回退 `context_length`，再缺省为 `1024000`）；
   - `input`：`supportsImages` 为真时 `["text", "image"]`，否则 `["text"]`；
   - `reasoningEfforts`：`supportsReasoning === true` 时为 `{ low: "low", high: "high", max: "max" }`，若探测到支持关闭思考则加上 `off: null`；非推理模型为 `false`。
4. 与当前配置做语义比较，完全一致时不写文件。需要写入时先保留 5 代备份（`cordis.patch.yml.bak-model-sync` 等），再临时文件 + 原子重命名替换。
5. DSH HMR 监听 profile 的 patch 文件，写入后自动生效，无需重启 DSH。

### 限制与注意事项

- 只支持 Desktop profile；只维护 `tencent` 这一个 provider 的 `models`。
- 首次同步时间与周期目前是内置常量（10 秒 / 6 小时），不提供配置项。
- `off` 探测会针对每个新模型发送一次极小请求（`max_tokens: 8`），会消耗可忽略的 token；探测结果缓存在 `state.json`，想重新探测可删除该文件中的 `offSupport` 缓存。
- 如果 API 暂时返回异常少或缺失的模型列表，防误删保护可能让本次同步失败并保持原配置不动；检查日志中的 `error` 字段。
- 插件读取本地凭据仅用于请求 `https://tokenhub.tencentmaas.com`，不会把 Key 写入配置、日志或状态文件。

## 开发

```sh
npm install
npm test
npm pack --dry-run
```

- `lib/sync.js`：同步核心逻辑（可独立导入/测试）。
- `lib/index.js`：DSH 插件入口（定时调度与防重入）。
- `lib/cli.js`：手动运行 / `--dry-run` 预览。
- `cordis.patch.yml`：DSH bundle 声明，插入 `id: tencent-model-sync`，包名为 `dsh-tencent-model-sync`。

欢迎提 Issue 与 PR。

## License

[MIT](LICENSE)
