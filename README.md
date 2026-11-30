# LiteLoaderQQNT-QQ-Broadcast（QQ 群发助手）

一款面向 **LiteLoaderQQNT v4** 的纯文本群发与定时任务插件。直接复用当前已登录的电脑版 QQNT 会话，无需额外启动外部协议端，也不会把桌面 QQ 踢下线。

## 主要功能

- **复用当前登录会话**：无需重新扫码，按 QQ 号隔离保存通讯录、收件名单、定时任务与发送历史。
- **类 QQ 联系人选择器 + 原生/自定义群聊分组双兼容**：
  - 显示好友与群聊圆形头像、备注名与原昵称/原群名、QQ 号/群号，以及黄色 `群主` / 蓝色 `管理员` 群称号标签；
  - 单独使用时自动按 QQ 原生群分类（**我创建的群聊 / 我管理的群聊 / 我加入的群聊**）展示并支持整组全选；
  - 安装 [LiteLoaderQQNT-Group-Categories](https://github.com/awaqwq23/LiteLoaderQQNT-Group-Categories) 后自动联动展示自定义群分组及拖拽顺序，并支持在选择器内一键切换 **自定义群分组 / 原生群分组**；
  - 支持按「全部 / 好友 / 群聊」快速筛选、中文输入法安全搜索及已选对象胶囊栏。
- **收件名单管理**：将常用对象保存为可复用名单，支持重命名、增删成员及关联任务联动清理。
- **多条顺序发送**：正文中用单独一行 `---` 分隔多条纯文本，自动按顺序逐条发出。
- **后台定时任务**：在 Electron 主进程后台运行（关闭设置页不影响触发）；支持**固定时间**与**时间段内随机一次**（支持跨午夜，重启沿用当天同一随机时刻，同日去重）。
- **防风控保护机制**：
  - 仅发送纯文本消息，不伪造 ARK 卡片、不发 `@全体成员`；
  - 支持配置每两条消息之间的**随机发送间隔**（支持小数秒，默认 `3 ~ 7` 秒）；
  - 发送前二次核对弹窗，遇到超时/断连（「结果未知」）自动熔断停止当前批次，防止重复发包；
  - 随时一键停止正在进行的发送批次。

## 前置依赖

本插件依赖以下前置插件（请先安装并启用）：

- [LiteLoaderQQNT](https://github.com/LiteLoaderQQNT/LiteLoaderQQNT)（`manifest_version: 4`）
- [qwqnt-ipc-interceptor](https://github.com/qwqnt-community/qwqnt-ipc-interceptor)（`slug: ipc_interceptor`）

## 安装方法

1. 先安装并启用前置插件 `ipc_interceptor`。
2. 前往本仓库 [Releases](https://github.com/awaqwq23/LiteLoaderQQNT-QQ-Broadcast/releases) 下载 `qq_broadcast.zip`。
3. 解压到 LiteLoaderQQNT 的 `plugins/qq_broadcast` 目录（确保 `manifest.json` 位于 `plugins/qq_broadcast/manifest.json`）。
4. **完全退出并重启 QQ**，进入 **设置 → LiteLoaderQQNT → QQ 群发助手** 即可使用。

## 合理使用与免责声明

- 本插件仅供个人学习交流与日常通知提醒使用，请遵守腾讯 QQ 服务条款与相关法律法规，**请勿用于垃圾广告、骚扰或高频刷屏**。
- 批量发送消息时请合理设置发送间隔与单次人数，避免触发平台频率限制；因不当使用造成的账号限制由使用者自行承担。

## License

[MIT](./LICENSE)
