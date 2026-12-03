# ST Chat Guard

给 SillyTavern **1.18.0** 用的聊天记录保护插件。切换聊天、切换正则或其他操作触发重载时，插件会等当前聊天读完再放行保存，防止加载中的空记录覆盖磁盘上的原档。支持角色聊天和群聊。

**安装在酒馆服务端。** 需要能访问酒馆的安装目录并重启服务，可单独使用，无需安装柏宝箱或酒馆助手。

## 安装与验证

1. 在项目的 **Releases** 页面下载 `ST-Chat-Guard-v0.1.1.zip`。解压到酒馆的 `plugins/`，确认入口文件的位置是 `plugins/st-chat-guard/index.mjs`。
2. 打开酒馆正在使用的 `config.yaml`，找到 `enableServerPlugins`，设为 `true`。
3. 重启酒馆，再刷新浏览器。服务端日志出现 `[ST Chat Guard] Active for SillyTavern 1.18.0` 就表示启动成功。也可以在已登录酒馆的浏览器里打开同一站点的 `/api/plugins/st-chat-guard/status`，查看是否返回 `"active":true`。

Docker 用户把 ZIP 解压到宿主机上挂载给 `/home/node/app/plugins` 的目录，编辑挂载的 `config/config.yaml`，然后重启酒馆容器。容器内运行酒馆的用户需要能写入 `plugins/st-chat-guard/` 和酒馆的 `public/`。没有挂载 `plugins` 时，可以参照 [SillyTavern Docker 安装指南](https://docs.sillytavern.app/installation/docker/) 设置。

如果状态页返回 404，先检查 `index.mjs` 的路径和配置开关，再查看启动日志。酒馆版本不匹配、其他插件修改了相同源码，或目录权限不足时，日志会给出启动失败的原因。[SillyTavern 服务端插件说明](https://docs.sillytavern.app/for-contributors/server-plugins/)

## 使用时会看到什么

- 加载时尝试发送，草稿会保留。等聊天内容显示后，可以再按一次发送。
- 如果提示「读取聊天失败，已暂停写入」，重新打开当前聊天。读取成功后会恢复正常保存。
- 强制覆盖、保存成零条消息或删除单份聊天前，插件会先留一份原档。原档保存失败时，会取消该次操作并提示检查目录权限和剩余空间。

保护覆盖酒馆原生的聊天加载和保存流程。第三方直接改文件、删除整个角色或群组、两个已加载的标签页互相覆盖，以及绕过加载保护且未触发原档快照的部分截短，仍需依靠常规备份。柏宝箱的聊天恢复开关可以同时使用，两个功能都生效时可能出现重复提示或补写旧记录。

## 找回聊天

1. 在酒馆的数据目录里打开 `<用户名>/backups/st-chat-guard/`，默认完整路径是 `data/<用户名>/backups/st-chat-guard/`。
2. 按档名、操作类型和时间找到对应的 `.jsonl`。在酒馆里打开原来的角色或群组，从聊天输入框旁的菜单进入 **管理聊天文件 → 导入聊天**。导入会创建一份新会话，可以打开核对消息。
3. 如果这里找不到副本，再检查同一用户目录下酒馆自带的 `backups/`。插件的原档副本会保留在服务器上，由管理员自行管理。

[SillyTavern 聊天文件管理说明](https://docs.sillytavern.app/usage/core-concepts/chatfilemanagement/)

## 停用、卸载或升级酒馆

在 `plugins/st-chat-guard/` 创建 `config.json`，内容如下。

```json
{"enabled": false}
```

重启酒馆并刷新浏览器。确认日志出现 `Disabled by config.json`，或状态页返回 `"active":false`，表示插件已恢复原生聊天流程。需要再启用时，改成 `true` 后重启并刷新浏览器。

要卸载或升级酒馆，请先完成上面的恢复流程，再移走插件目录或升级酒馆。前端原始源码备份在 `plugins/st-chat-guard/source-backups/`，恢复完成前请保留该目录。已生成的聊天快照在数据目录里，停用后仍可导入。升级后请查看对应酒馆版本的兼容说明再启用。

如果无法正常启动酒馆，可以先停止服务，在 **SillyTavern 1.18.0** 安装目录执行 `node plugins/st-chat-guard/index.mjs restore`。再按上述方法设置 `"enabled":false`，重启酒馆。

## 反馈问题

提交 Issue 时可附上酒馆版本、插件版本、安装方式、复现步骤和相关的 `[ST Chat Guard]` 日志。发出前请删去私人路径、账号、密钥及聊天内容。建议使用一份测试聊天来说明复现过程。

## 开发与测试

`npm test` 运行单元测试，无需安装插件依赖。下面的命令在独立的本地实例上运行 HTTP 和回退测试，只使用酒馆的源码、依赖和合成聊天。

```sh
node tests/host-integration.mjs "/path/to/SillyTavern" --rollback
```

加 `--browser` 可运行浏览器测试，需要 Python Playwright 和 Chromium。测试文件默认保留在系统临时目录的 `st-chat-guard-tests/` 下，可用环境变量 `ST_CHAT_GUARD_TEST_DIR` 指定位置。
