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

先下载 1 张做真实验证：

```bash
node dist/cli.js download ACTIVITY_NO \
  --acknowledge-rights \
  --limit 1 \
  --output ./downloads/ACTIVITY_NO
```

验证通过后去掉 `--limit 1` 即可继续全量下载。程序会读取同一输出目录中的
`.photoplus/manifest.sqlite`，跳过已经完成的照片，并继续 `.part` 文件。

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
4. 已知的相册日期；
5. `unknown-date`。

不带时区的相机 EXIF 是拍摄现场的墙上时间。程序直接保留其年月日，不使用运行
电脑的时区做静默换日。

## 隐私与恢复数据

`.photoplus` 可能包含活动/照片 ID、原始文件名、EXIF 日期、下载状态和 SHA-256，
但不会保存带签名的原图 URL。它和下载目录均已被 `.gitignore` 排除，请勿上传到
GitHub、工单或聊天记录。

如相册所有者可以从工作台生成官方打包下载分享链接，应优先使用官方流程。当前
项目尚未获得可脱敏的官方分享包协议样本，因此没有猜测或伪造该适配器。
