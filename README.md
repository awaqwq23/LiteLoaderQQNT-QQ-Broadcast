# LiteLoaderQQNT-QQ-Broadcast（QQ 群发助手）

一款面向 **LiteLoaderQQNT v4** 的文字、文件群发与定时任务插件。直接复用当前已登录的电脑版 QQNT 会话，无需额外启动外部协议端，也不会把桌面 QQ 踢下线。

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
  - 不伪造 ARK 卡片、不发 `@全体成员`；
  - 支持配置每两条消息之间的**随机发送间隔**（支持小数秒，默认 `3 ~ 7` 秒）；
  - 发送前二次核对弹窗，遇到超时/断连（「结果未知」）自动熔断停止当前批次，防止重复发包；
  - 随时一键停止正在进行的发送批次。

## 专属祝福

本功能需在 Windows 下搭配群发助手 1.5 与 QQ 语音助手 1.1 使用。进入后点击新建祝福，填写任务名、日期、开始与截止时间，再按名单勾选好友。任务按本机时间一次性执行，若截止时间早于开始时间则自动顺延至次日。

每位好友都必须配有录音，支持在插件内录制或批量导入。录音时按 `Alt+R` 开始与停止，满 58 秒自动停止，按 `Alt+P` 试听、`Alt+N` 切下一位，录完自动跳到下个未录好友。也可选择文件夹批量导入，文件按 `123456789_备注.mp3` 或 `123456789.wav` 命名，转码上限 60 秒，重复文件或已有录音的条目自动跳过。

录音就绪后可为好友设置优先、附加文字与图片或开启合并发送，合并发送会在本人会话留下记录。你还可导出含 QQ 号与姓名的 JSON 文案表给脚本或 AI 整理，插件只将文案表保存到你选择的本机路径，重新导入时仅按 `peer` 匹配更新文字与标记，不会自动排期。

最后点击「核对并排期」，逐人核对后确认名单和时段，确认前默认保存为草稿。确认后在时段内开始发送，超过截止时间不再启动新的发送，已受理发送不保证最终送达，期间需保持 QQ 在线且电脑唤醒。

## 文件与语音

- **QQ 群发助手 1.5**：支持手动与定时群发，可调整文字和附件的顺序，音频可单独选择作为语音发送。
- **Windows QQ 语音助手（`qq_voice`）**：支持独立安装。两个插件均依赖 `ipc_interceptor`，安装或更新后需重启 QQ 生效。
- **语音发送**：打开 QQ 语音助手设置页，或在聊天窗口按 `Ctrl+Alt+V`，选择好友/群与本机音频文件（最长 60 秒），确认后发送。
- **语音导出**：播放语音后，在语音气泡上 `Shift+右键` 即可导出为 MP4（仅含 AAC 音轨）、M4A、MP3、WAV 或 SILK。

### 图片与聊天记录

手动任务和定时任务均支持直发图片与合并转发聊天记录。

点击“添加文件”后，PNG、JPG、JPEG、GIF、WebP、BMP 会默认作为图片直接发送，并在聊天气泡中预览，也可以逐个改为“作为文件”发送。JSON 附件中的 `type` 支持 `image` 或 `file`，也可直接运行下面这行命令生成一份含图片的任务草稿。

```
node qq_voice/cli.cjs draft image C:\media\photo.png task.json
```

合并转发会读取已有消息。先在 QQ 主窗口或独立窗口打开来源会话并滚动到想要转发的消息，再到群发助手点击“选聊天记录”，选择会话和同一会话内的多条消息，发送时会按时间合并成一张聊天记录卡片。单选已有的聊天记录卡片时，可直接转发该卡片。已有聊天记录与自编消息同批发送时，请使用逐条发送模式。原消息失效或 QQ 拒绝时，不会改成逐条发送。

### 排序和合并新消息

点击「＋ 文字」和「添加文件」可组合多条内容，拖动序号或使用上移、下移按钮即可调整顺序，单独一行 `---` 写法也会自动拆成多条，手动发送与定时任务均支持。

默认按顺序逐条发送。勾选「合并成一条聊天记录」需至少包含两条自编文字、图片、文件或语音，不支持嵌套已有聊天记录，且在明确提示并确认后才会提交。每批发送或每次定时触发时，程序会先按顺序把原素材发送到自己的 QQ 会话，留下记录并可能同步到其他设备。收齐每条消息的成功回执后，才向每位收件人发送一张合并转发卡片。合并失败时不会拆开发送。

JSON 版本 1 可用 `parts` 数组替代 `text` 和 `attachments`，两者不能同时使用。数组中按顺序混放字符串和带 `type`、`path` 的文件对象（`image`、`file`、`voice`），并搭配 `merge` 布尔值控制合并。

```json
{
  "version": 1,
  "merge": true,
  "parts": [
    "第一段通知文字",
    { "type": "image", "path": "C:/media/banner.png" },
    { "type": "file", "path": "C:/media/report.pdf" },
    { "type": "voice", "path": "C:/media/notice.amr" }
  ]
}
```

### 源码构建

先安装 Node.js 与 npm，准备支持 AAC 和 MP3 编码的 Windows FFmpeg。在仓库根目录运行以下命令。

```powershell
powershell -File ./build.ps1 -FFmpeg C:\tools\ffmpeg.exe
```

构建完成后，将在 `dist` 目录下生成两个独立的 zip 安装包。

### JSON 草稿与命令行工具

支持通过 AI 或脚本生成 JSON 草稿，在群发助手中点击 **导入 JSON 草稿**，核对收件人和附件后确认发送。定时草稿导入后默认处于暂停状态。

构建后可在仓库根目录直接调用 Node 脚本。

```powershell
# 生成仅含附件的草稿
node qq_voice/cli.cjs draft voice C:\media\a.mp3 task.json

# 导出本地 amr 语音缓存
node qq_voice/cli.cjs export C:\media\a.amr out.mp4
```

以下草稿在周一至周五每天 09:00 到 18:00 之间随机触发一次。

```json
{
  "version": 1,
  "text": "会议提醒",
  "listId": 1,
  "attachments": [
    { "type": "file", "path": "C:\\media\\agenda.pdf" },
    { "type": "voice", "path": "C:\\media\\a.mp3" }
  ],
  "schedule": {
    "clock": "09:00",
    "days": [0, 1, 2, 3, 4],
    "endClock": "18:00"
  }
}
```

- `version`：固定为 `1`。
- `text`：文字内容字符串；`listId`：收件名单页显示的数字 ID。
- `attachments`：附件数组，每项 `type` 为 `file`、`image` 或 `voice`，`path` 为本机绝对路径。
- `schedule`：定时配置，`clock` 为 `HH:mm`，`days` 为周一 `0` 到周日 `6` 的数组，`endClock` 可省略。
- 手动草稿请省略 `schedule`，并用 `recipients` 数组代替 `listId`，每项包含 `kind`（`friend` 或 `group`）与 `peer`（字符串格式的 QQ 号或群号）。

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
