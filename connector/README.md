# DSHOS Link · Windows 桌面插件

把 Windows 上的 **DeepSeek Harness（DSH）** 与鸿蒙手机配对后，可以在手机上继续电脑里的会话、补发图片和文件、接收任务完成提醒。电脑负责运行任务。同一局域网可免费直连，跨网连接可使用 Pro 加密中继。

[项目首页](../README.md) · [安装与配对](docs/windows-installation.md) · [最近更新](#最近更新) · [新版使用图解](#新版使用图解) · [桌面兼容](docs/dsh-desktop-compatibility.md)

正式用户安装 [npm 插件 0.3.0](https://www.npmjs.com/package/@dshos-link/connector/v/0.3.0)。已在官方 DSH 0.2.2-rc.5 使用正式 0.2.21 的用户，可在首页提示中点 **立即更新**，重开后沿用原配对、会话和草稿。本目录的公开源码对应 [v0.2.21](https://github.com/laoju188/dshoslink-connector/tree/v0.2.21)。

## 最近更新

| 插件版本 | 发布日期 | 这次更新了什么 |
| --- | --- | --- |
| **0.3.0** | 2026-12-06 | 专业助手新增**应用密码学顾问**，可为当前草稿选择、更换或取消角色。「推荐下一句」提供可编辑的追问建议。两项功能有各自的开关。 |
| **0.2.21** | 2026-11-27 | 修复页面更新中断后插件设置页可能空白的问题。升级助手 0.1.7 可从已验证的缓存恢复上一版。 |
| **0.2.20** | 2026-11-27 | 配对码暂时无法输入时，现会显示原因。点「重新检测网络」可重新查找电脑的局域网地址。 |

[完整变更日志](../CHANGELOG.md)

## 新版使用图解

手机上的两项新功能需要 **DSHOS Link 1.2.0**，配合 Windows 插件 **0.3.0** 和官方 DSH **0.2.2-rc.5**。手机安装及更新以华为应用市场实际提供的版本为准。已配对的设备可继续打开原会话。

### 打开你想用的功能

**手机**打开「我的 → 账号与设置 → 通用」，**电脑**打开「插件 → DSHOS Link」。分别滑动「专业助手」和「推荐下一句」，可以只开其中一项。设置会与当前配对的另一端同步。推荐首次使用默认关闭，升级会保留已有选择。

**手机 · 通用设置**

<img src="../assets/screenshots/releases/0.3.0/phone-settings.png" width="540" alt="鸿蒙通用设置中的专业助手和推荐下一句，两项各有独立滑动开关">

**电脑 · 插件设置**

<img src="../assets/screenshots/releases/0.3.0/desktop-settings.png" width="720" alt="DSHOS Link 插件设置页的专业助手和推荐下一句开关">

### 选一位应用密码学顾问

应用密码学顾问可以帮你比较密码存储、签名和密钥轮换方案。在已有会话中选择角色，写好问题后再发送。

**电脑 · 找到「专业助手」下拉入口**

看输入框底部的工具行。「专业助手」在工作区权限和模型选择之间，右侧有一个向下的小箭头。

<img src="../assets/screenshots/releases/0.3.0/desktop-expert-toolbar.png" width="720" alt="DSH 输入工具行从左到右可见工作区内修改、专业助手下拉入口和模型选择">

**电脑 · 展开菜单，选中顾问**

点「专业助手」展开角色列表，可搜索“密码”，也可以直接点「应用密码学顾问」预览。出现「待确认」后，点菜单底部的 **使用此角色** 将它应用到当前草稿。只想看看角色时，按 **Esc** 即可收起菜单，继续写原来的草稿。

<img src="../assets/screenshots/releases/0.3.0/desktop-expert-dropdown.png" width="650" alt="DSH 正式版菜单在专业助手按钮上方展开，应用密码学顾问一行显示待确认，底部是取消与使用此角色">

**手机 · 查看或取消已选角色**

点手机输入栏的 **专家**，搜索“密码”，可先查看「详细介绍」，再点 **使用此角色**。想换人就重新打开列表，点角色标签旁的 **×** 可以取消。正文会保留，由你手动发送。

![手机输入栏上方的应用密码学顾问标签及取消按钮](../assets/screenshots/releases/0.3.0/expert-selected.webp)

例如可以问：“保存用户密码时，为什么每个密码都要使用不同的盐值？”

### 采纳推荐，再决定是否发送

开启「推荐下一句」后，在会话里发一条普通消息。收到回复并出现建议时，手机点 **使用推荐**。下图中，关于月食的追问从建议变成了输入框里可以编辑的草稿。

**手机 · 收到建议**

<img src="../assets/screenshots/releases/0.3.0/phone-offer.png" width="620" alt="手机收到关于月食的追问建议，旁边有使用推荐按钮">

**手机 · 点按后可继续编辑**

<img src="../assets/screenshots/releases/0.3.0/phone-adopted.png" width="620" alt="采纳后的追问显示在手机输入框内，等待编辑或发送">

**电脑 · 按 Tab 采纳灰字**

![电脑输入框中的灰色建议及 Tab 采纳提示](../assets/screenshots/releases/0.3.0/desktop-offer-tab.png)

在电脑上按 **Tab** 会把灰字写入草稿。两端都可以改写后手动发送，也可以忽略建议。生成建议可能占用当前会话的模型额度。[更多使用说明](docs/experts-and-next-reply.md)

## 安装与开发文档

[安装、配对和排障](docs/windows-installation.md) · [桌面兼容](docs/dsh-desktop-compatibility.md) · [构建说明](docs/building-windows-package.md) · [第三方声明](THIRD_PARTY_NOTICES.md)
