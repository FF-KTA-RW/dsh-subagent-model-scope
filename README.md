# dsh-subagent-model-scope

**简体中文** | [English](./README.en.md)

**[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 插件：按工作区 / 按会话配置子代理可用模型，对已有会话即时生效。**

DSH 的「子智能体 → 模型选择」是全局设置；本插件在委派工具的调用路径上增加了一道按工作区 / 会话求值的闸门，**允许以更细的颗粒度收窄子代理可用的模型，且对已有会话也立即生效**。

> 插件仍以 DSH 本身的 **"插件 → 子智能体 → 模型选择" 为子代理模型清单的上限**，接受 DSH 配置为总控。

## 特性

- **即时生效**：配置修改后即刻生效，下一轮对话即可使用新规则，不需要重启 DSH 、新开会话。
- **两级作用域**：同一时刻只有一层配置起作用——会话级优先于工作区级，该层没配置就继承上一层，两层都没配置则**实时跟随 DSH 当前设置**（改完 DSH 设置即刻生效，不需要重建会话）。
- **三种状态**：配置白名单 / 继承上级 / 禁用（该作用域不能发起任何委派）。

## 使用方法
- **启用插件**：在 "插件" 中启用本插件：dsh-subagent-model-scope
- **配置子代理清单**：进入 设置 → 子代理模型，选中需要配置的工作区，或展开工作区后选中需要配置的会话，在右侧勾选当前工作区/会话允许使用的子代理模型，点击保存。
- **三种状态**：插件默认继承上一级配置，勾选模型并保存后仅将选中的模型纳入白名单，点击 "继承" 按钮即可继承上一级的配置，点击 "禁用" 将禁用当前工作区/会话的子代理委派。

![子代理模型设置页：左栏工作区与会话，右侧模型白名单](assets/setting.png)

## 安装

```sh
dsh plugin --profile <profile> add dsh-subagent-model-scope
```

也可以从本地目录安装（开发用）：

```sh
dsh plugin --profile <profile> add link:/absolute/path/to/dsh-subagent-model-scope
```

要求 DSH **0.3.0-rc.2 ～ 0.3.0-rc.5**，或 **0.4.0-rc.1 起、0.5.0 以下**。运行时版本不在此范围时，DSH 会跳过本插件并给出诊断，而不是带着不兼容运行。

装好后 **重启 DeepSeek Harness** 即可生效。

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
        - provider: <provider-id>
          model: <vendor/model-id>
      <another-workspace-id>: []          # 空数组 = 继承，不是「全禁」
    sessions:
      <session-id>: { disabled: true }    # 该会话不能发起任何委派
```

| 值 | 含义 |
|---|---|
| `[{ provider, model }, ...]` | 该作用域的白名单（仍与上游上限求交集） |
| `[]` 或不写 | 该层未配置，继承上一级 |
| `{ disabled: true }` | 该作用域禁止任何委派（含 `subagent` / `subagent_fork` / `workflow`） |

作用域生效顺序：**会话 > 工作区 > DSH 设置（实时）**；某层没配置就继承上一层，空数组等于「该层未配置」。

> 「继承 DSH 设置」读的是设置页此刻的值：DSH 里新增的模型会立刻可用，移除的模型会立刻失效。
>
> 「子智能体 → 模型选择」这个总开关**优先于任何作用域配置**：它在 DSH 里被关闭时，即使某个工作区/会话勾选了模型，也只能使用父会话自身的模型（`subagent`、`subagent_fork`、`workflow` 一视同仁）。

## 环境变量

| 变量 | 作用 |
|---|---|
| `DSH_SUBAGENT_MODEL_SCOPE_LOG` | 诊断日志路径；设为 `off` 关闭。默认 `~/.dsh/subagent-model-scope.log` |
| `DSH_PROFILE_DIR` | `scripts/check-install.mjs` 检查的 profile 目录，默认 `~/.dsh/profiles/desktop` |
| `DSH_INSTALL_ANCHOR` | `scripts/check-install.mjs` 用的 dsh 安装锚点 `package.json`，默认按 `process.execPath` 推定 |
| `DSH_CHECK_RESULT` | `scripts/check-install.mjs` 报告输出路径，默认写到包根目录 |

## 工作原理（简述）

1. **Host 半侧**在根 context 上注册一个 `tools.guard()`。每次工具调用前，guard 用会话 id 查作用域配置：0.4 按 `Workspace.sessionIds` 判断工作区归属，0.3 旧字段 `workspace.path` 的 cwd 匹配作回退。命中且越界就返回拒绝理由。
2. **接管同名工具**：DSH 0.3 的「子智能体 → 模型选择」是全局的实时设置；插件在 `agent.ctx` 注册同名的 `subagent` / `list_subagent_models`，把按工作区 / 会话求值的规则叠加到全局设置之上（全局设置仍是天花板）。接管定义沿用 0.3 / 0.4 共有的 `guidance` / `host: independent`；0.4 的工作区归属改读 `Workspace.sessionIds`（子代理子会话沿 `parentSession` 继承创建者的工作区）、父路由改读 `Agent.model.current()`，并保留 0.3 的旧形态回退。默认子代理模型与空字符串路由字段按上游语义处理。
3. **Client 半侧**是设置分区，所有写入走 `configForms`，写入的正是插件自己的 namespace。

诊断日志默认写到 `~/.dsh/subagent-model-scope.log`，每行以 UTC 时间戳开头，排障时先看它。

## 已知限制

- `@deepseek-ai/schemastery` 由 DSH 提供（不在本包依赖里）。**直接用普通 Node 跑 `npm test` 时它解析不到，插件会导出 `Config = undefined`**——设置页读不到配置、无法保存，但 guard 与工具接管不受影响。这是测试环境的行为，装进 DSH 后不会出现。
- 会话被**取消归档**后，其配置已在归档时清理，需要重新配置。
- Host 侧接管副本按 DSH 0.3.0-rc.2 与 0.4.0-rc.1 共有的 `tool-subagent` 契约编写；DSH 大版本变更后需要复核这些内部契约。
- 插件在 Host 侧接管了同名工具并注册 `tool:subagent` guidance 与 `tool:subagent:depth` context，DSH 上游改动这些接口时需要同步更新。
- DSH 0.4 的多级子代理工作区归属沿 `parentSession` 的 live SessionStore 查找祖先；若重启后只恢复孙会话、中间子会话不在 live store，祖先链会断并回落 DSH 全局设置（尚未接入完整的异步祖先查询）。

## 许可

[MIT](./LICENSE)。上游派生代码的版权声明见 [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md)。
