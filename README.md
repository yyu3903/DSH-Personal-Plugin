# DSH-Personal-Plugin

个人 DeepSeek Harness（DSH）插件集合。

## 插件列表

| 插件 | 说明 |
| --- | --- |
| [`dsh-prompt-optimizer`](dsh-prompt-optimizer/README.md) | 聊天输入框“优化提示词”按钮：读取当前草稿，调用当前模型优化后回填，不自动发送 |

## 安装

在仓库根目录执行（以 `dsh-prompt-optimizer` 为例）：

```bash
dsh plugin --profile desktop add "$(pwd)/dsh-prompt-optimizer"
```

安装后重启 DeepSeek Harness 生效；卸载：

```bash
dsh plugin --profile desktop remove dsh-prompt-optimizer
```

各插件的详细说明、兼容版本与测试方式见对应插件目录下的 `README.md`。
