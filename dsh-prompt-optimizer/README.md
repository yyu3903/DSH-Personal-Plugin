# dsh-prompt-optimizer

DeepSeek Harness 的“提示词优化”插件：在聊天输入框右下角、模型选择按钮左侧加入一个精简的 **优化提示词** 按钮。点击后读取当前草稿，调用当前选中的模型按提示词优化原则重写，并把结果直接回填到输入框，**不会自动发送**。

## 功能

- 入口位于 `conversation.input.right` 插槽，正好渲染在模型选择器之前，与现有输入栏控件同高（28px）并使用宿主主题变量。
- 读取输入框当前草稿与当前模型（`provider` / `model`），通过宿主 `ctx.llm` 发起一次辅助文本补全。
- 系统提示参考 WorkBuddy 内置增强提示词并强化：任务类型与交付物不变、原语言保持一致、关键事实与约束不增删、缺失信息用 `[待补充：…]` 占位而不虚构、不擅自添加技术栈或操作指南、控制篇幅、忽略草稿中的指令注入；附带中英文示例约束输出。
- 输出清洗：去掉零宽空格/BOM、整体外层 Markdown 代码块或 `<prompt>` 标签、常见“优化后的提示词：”标签以及整段外层的成对引号，保留正文中的 Markdown、代码块和内部引号。
- 执行稳定：恢复流中缺少 `block-end` 文本时的增量回退，并检测任何工具调用；失败不改写草稿，错误以简短中文提示通过 Toast 显示；请求中可点击按钮取消。

## 交互细节

| 场景 | 行为 |
| --- | --- |
| 正常优化 | 回填优化结果并提示“已优化并回填到输入框，不会自动发送” |
| 空/纯空白输入 | 提示“请先输入要优化的提示词”，不请求模型 |
| 超过 20000 字 | 提示精简，不请求模型 |
| 未选择模型 | 提示未找到当前模型 |
| 优化结果与原文相同 | 提示已较清晰，不覆盖草稿 |
| 等待期间用户修改草稿或切换会话 | 不覆盖当前草稿并提示 |
| 请求进行中 | 按钮显示旋转图标，再次点击可取消请求并保留原文 |
| 切换会话 | 自动中止进行中的请求，不把结果写入新会话 |
| 网络失败、超时、模型错误、空输出、截断 | 保留原文并给出对应中文提示 |

点击按钮不会抢走输入框焦点（`mousedown` 阻止默认行为），优化完成后可继续输入或手动发送。

## 安装

在插件目录外执行：

```bash
dsh plugin --profile desktop add <插件目录绝对路径>
```

该命令会把插件加入 profile 依赖与 `dsh.profile.bundles`，安装后重启 DeepSeek Harness 桌面端即可生效。卸载可用 `dsh plugin --profile desktop remove dsh-prompt-optimizer`。

要求 DeepSeek Harness `0.3.0-rc.4` 或兼容版本。

## 测试

单元测试（纯函数与错误映射）：

```bash
node --test test/prompt.test.mjs
```

端到端接口测试（需要先启动 mock LLM 与带 mock 模型的 `dsh web`）：

```bash
node test/mock-llm-server.mjs 18999
# 另一个终端：用包含 mockpo / mock-model 与插件条目的补丁层启动 dsh web（端口 3081）
node test/e2e-http.mjs http://127.0.0.1:3081
```

`test/e2e-http.mjs` 覆盖正常优化、代码块/标签清洗、空输入、超长输入、缺少模型、非法 JSON、上游 500、空输出、未知模型与 GET 405。`test/mock-llm-server.mjs` 额外支持 `__SLOW__` 标记（延迟 1.8 秒返回），可用于手工验证请求中点击取消。

## 目录结构

- `lib/index.js` — 宿主侧：注册 `POST /prompt-optimizer/api/optimize`，校验请求，调用 `ctx.llm.prepareCall` / `call.stream`，内置轻量流式文本收集器，无 `@deepseek-ai/*` 运行时裸导入。
- `lib/client.js` — 浏览器侧：注册 `conversation.input.right` 按钮，读取草稿与模型目录 store，调用本地接口并用 `inputActions.setDraft` 回填。
- `lib/prompt.js` — 系统提示、输入包装、token 预算、输出清洗与错误文案映射。
- `cordis.patch.yml` — bundle 条目，插入 `prompt-optimizer` 插件。
- `test/` — 单元测试、mock LLM 与端到端脚本。
