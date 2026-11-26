# dsh-subagent-model-scope

**简体中文** | [English](./README.en.md)

**[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 插件：按工作区 / 按会话收窄子代理可用的模型，对已有会话即时生效。**

DSH 在会话创建时把子代理的模型白名单一次性写进会话日志，之后只认第一条记录。结果是：**已经开着的会话，改不了它能用的子代理模型**，只能新开会话。这个插件在委派工具的调用路径上加了一道按作用域求值的闸门，让已存在的会话也能立刻按新的白名单收窄。

> 它只能**收窄**，不能放宽。DSH 自身的 `subagent-model-selection-settings` 仍是上限，插件在其结果上再做一次交集。

## 特性

- **即时生效**：改完设置，下一个委派调用就按新规则走，不重启、不新开会话。
- **两级作用域**：会话级优先于工作区级，工作区级优先于「未配置」。
- **三态**：配置白名单 / 继承上级 / 禁用（该作用域不能发起任何委派）。
- **只能收窄**：与上游白名单求交集，永不越过 DSH 自身允许的模型集合。
- **设置页**：左侧工作区 → 会话树，右侧勾选模型；模型显示名优先取模型目录里的 `name`。

## 安装

```sh
dsh plugin --profile <你的 profile> add dsh-subagent-model-scope
```

也可以从本地目录安装（开发用）：

```sh
dsh plugin --profile <profile> add link:/absolute/path/to/dsh-subagent-model-scope
```

装好后**重启一次 DeepSeek Harness**，然后到 设置 → 子代理模型（或插件注册的设置分区）里配置。

### 从源码开发

```sh
git clone https://github.com/FF-KTA-RW/dsh-subagent-model-scope.git
cd dsh-subagent-model-scope
npm test                      # 全部断言，无需任何依赖
node scripts/check-install.mjs # 检查这个包能不能被 dsh 正常装载
```

仓库没有构建步骤：`index.js` 是 Host 半侧，`client.js` 由 `window.__ModuleLoader__` 直接加载。

## 配置

两个字段都是 `.volatile()`，写进 profile 的 `cordis.patch.yml` 后即时生效。

```yaml
- id: subagent-model-scope
  name: dsh-subagent-model-scope
  config:
    workspaces:
      <workspace-id>:
        - provider: commandcode
          model: deepseek/deepseek-v4-pro
      <another-workspace-id>: []          # 空数组 = 继承，不是「全禁」
    sessions:
      <session-id>: { disabled: true }    # 该会话不能发起任何委派
```

| 值 | 含义 |
|---|---|
| `[{ provider, model }, ...]` | 该作用域的白名单（仍与上游上限求交集） |
| `[]` 或不写 | 该层未配置，继承上一级 |
| `{ disabled: true }` | 该作用域禁止任何委派（含 `subagent` / `subagent_fork` / `workflow`） |

作用域优先顺序：**会话 > 工作区 > 未配置**。空数组等于「继承」这一点是刻意的——否则「清空选择」和「禁止一切」在存储上无法区分。

## 环境变量

| 变量 | 作用 |
|---|---|
| `DSH_SUBAGENT_MODEL_SCOPE_LOG` | 诊断日志路径；设为 `off` 关闭。默认 `~/.dsh/subagent-model-scope.log` |
| `DSH_PROFILE_DIR` | `scripts/check-install.mjs` 检查的 profile 目录，默认 `~/.dsh/profiles/desktop` |
| `DSH_INSTALL_ANCHOR` | `scripts/check-install.mjs` 用的 dsh 安装锚点 `package.json`，默认按 `process.execPath` 推定 |
| `DSH_CHECK_RESULT` | `scripts/check-install.mjs` 报告输出路径，默认写到包根目录 |

## 工作原理（简述）

1. **Host 半侧**在根 context 上注册一个 `tools.guard()`。每次工具调用前，guard 用会话 id / cwd 反查作用域配置，命中且越界就返回拒绝理由。
2. **接管同名工具**：guard 只能否决，不能放宽；要让会话选到上游后来才允许的模型，必须在 `agent.ctx` 注册同名 `subagent` / `list_subagent_models`，把冻结的策略换成实时策略。
3. **Client 半侧**是设置分区，所有写入走 `configForms`，写入的正是插件自己的 namespace。

诊断日志默认写到 `~/.dsh/subagent-model-scope.log`，每行以 UTC 时间戳开头；排障时先看它。

## 已知限制

- `@deepseek-ai/schemastery` 由宿主提供。**在普通 node 里直接跑 `node test/host-half.mjs` 时它解析不到，插件会导出 `Config = undefined`**——设置页因此不存在，但 guard 与工具接管仍然生效。在真实 Host 里它总是可解析，这条只是让单测能在任意环境跑。
- 会话被**取消归档**后，其配置已在归档时清理，需要重新配置。
- 判定「已有会话的允许集合」依赖 DSH 上游的事件格式；上游大版本变更后需要复核。
- 插件在 Host 侧接管了同名工具与两段 system prompt，DSH 上游改动这两处时需要同步更新。

## 许可

[MIT](./LICENSE)
