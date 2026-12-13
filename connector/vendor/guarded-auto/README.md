# Link 如何使用官方 Auto 的代码

本目录基于 [DeepSeek Harness 的 Windows 0.2.2-rc.5 版本](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.5) 中的 `@deepseek-ai/dsh-experimental-auto-review`。保留 [DeepSeek 的 MIT 许可](LICENSE)。该适配由 DSHOS Link 维护，随连接器一起构建。

## 为什么分开管理授权

在隔离的 rc.5 宿主中，我们让两个会话使用官方实验性 Auto，在宿主运行期间停用该插件。两个会话的权限预设都变成了 `danger-full-access`，审批策略变为 `never`。这种变化可能让之后的操作绕过用户原本期待的人工确认。本次观察没有覆盖其他版本或所有异常情况。

Link 继续使用官方审查策略、模型调用和判定逻辑，单独管理每个会话的授权。它不修改 DSH 的可执行文件。启用官方 Auto 或检测到预设冲突时，Link 不允许并用两套审查。已有官方 Auto 会话请先完成当前任务，手动切回受限权限并核对审批策略，再更改插件设置。

- [审查实现](src/index.ts)和[超时处理](src/fallback.ts)负责请求模型、检查结果和处理迟到答复。
- [电脑侧授权](../../src/auto-review.ts)核对会话、模型和权限是否仍有效。只在「只读」或「工作区内修改」且审批策略为「询问」时启用。撤销时使原授权失效，可能取消对应会话正在执行的回合。
- [按会话核对与操作](../../src/session-auto-review.ts)供已配对的手机确认模式。模型允许一次审查不代表工具一定会执行，宿主权限和要求本人确认的操作仍然有效。

[手机使用步骤和费用说明](../../../README.md#如何在手机上使用) · [源码构建](../../docs/building-windows-package.md)
