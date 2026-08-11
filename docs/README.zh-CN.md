# PhotoPlus Downloader 中文说明

这是一个授权优先的 TypeScript 命令行工具：下载 PhotoPlus 直播相册原图，
读取照片自身 EXIF，并按拍摄日期归档。

> 相册公开可见，不代表自动获得批量复制、长期保存、传播或商业使用权。
> 只有在相册所有者、活动方、摄影方及其他相关权利人明确授权后，才可使用
> `--acknowledge-rights`。

本项目与 PhotoPlus 无隶属或官方合作关系。MIT 许可证只覆盖项目代码，不覆盖
照片、活动数据、接口或商标。

## 安装

要求 Node.js 22.12+ 与 pnpm 10：

```bash
pnpm install
pnpm build
```

只检查相册数量和预计容量，不下载图片：

```bash
node dist/cli.js inspect ACTIVITY_NO
```

确认授权后，先用 `--limit 1` 下载 1 张做安全验证：

```bash
node dist/cli.js download ACTIVITY_NO \
  --acknowledge-rights \
  --limit 1 \
  --output ./downloads/ACTIVITY_NO
```

验证通过后去掉 `--limit 1` 即可继续全量下载。程序会读取同一输出目录中的
`.photoplus/manifest.sqlite`，跳过已经完成的照片，并继续 `.part` 文件。
只有来源响应流正常结束、文件完成同步且 SQLite 已持久确认的完整 `.part` 才会
进入校验与发布；仅仅达到预期字节数不会被视为下载成功。
每个输出目录还使用独立的 SQLite 排他锁，避免两个进程同时修改；进程退出或被
终止后，操作系统会自动释放锁，无需猜测或删除 stale 锁文件。
最终文件不会被直接写成半成品：程序先在私有的 `.photoplus/publish/` 中完成并
同步一份 staging 文件，再通过不覆盖既有路径的硬链接发布。请预留“尚未下载的
字节数 + 每个并发任务一张完整照片”的空间。

离线查看状态及重新计算全部文件的大小/SHA-256：

```bash
node dist/cli.js status --output ./downloads/ACTIVITY_NO
node dist/cli.js verify --output ./downloads/ACTIVITY_NO
```

## 日期规则

目录日期依次采用：

1. 原图嵌入的 `DateTimeOriginal`；
2. 原图嵌入的 `CreateDate`；
3. 接口 `exif_timestamp`，按 `--event-timezone`（默认 `Asia/Shanghai`）解释；
4. 来源适配器明确提供且可信的相册日期；
5. `unknown-date`。

不带时区的相机 EXIF 是拍摄现场的墙上时间。程序直接保留其年月日，不使用运行
电脑的时区做静默换日。公开相册适配器不会从相册名称、上传时间或 CDN 路径猜测
相册日期；如果原图 EXIF 和接口 EXIF 时间都不可用，目录就是 `unknown-date`。

## 隐私与恢复数据

`.photoplus` 可能包含活动/照片 ID、原始文件名、EXIF 日期、下载状态和 SHA-256，
但不会保存带签名的原图 URL。仓库的 `.gitignore` 只自动排除默认顶层
`downloads/` 目录及通用恢复文件。若 `--output` 指向 Git 工作区内其他目录，必须先
把该目录加入 `.gitignore` 或 `.git/info/exclude`，确认 Git 已忽略后再下载。不要把
这些内容上传到 GitHub、工单或聊天记录。若 `git check-ignore` 不能确认工作区内的
自定义输出目录已被忽略，CLI 会在联网和创建目录前拒绝下载。

如相册所有者可以从工作台生成官方打包下载分享链接，应优先使用官方流程。当前
项目尚未获得可脱敏的官方分享包协议样本，因此没有猜测或伪造该适配器。
