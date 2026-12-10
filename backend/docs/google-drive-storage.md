# BFBAN Google Drive 存储配置

BFBAN 使用 Google Drive API v3 将新文件存入授权者的云端硬盘。图片、视频和 ZIP 仍通过站内的 `/api/service/file?filename=…` 地址访问。Google Drive 文件夹可保持私有，BFBAN 后端按现有证据链接规则提供文件内容。文件归属、上传配额和管理员权限由 BFBAN 管理。

## 授权 5 TB 账号

1. 在 Google Cloud 项目中启用 [Google Drive API](https://console.cloud.google.com/apis/library/drive.googleapis.com)，并配置 Google Auth Platform 的应用信息、目标用户和数据访问。使用个人账号时选择外部应用。长期部署时将应用发布为 **In production**。外部应用处于 **Testing** 时签发的 Drive 刷新令牌有七天有效期。 [Google OAuth 刷新令牌说明](https://developers.google.com/identity/protocols/oauth2#expiration)
2. 创建 **Web application** 类型的 OAuth 客户端，把 `https://developers.google.com/oauthplayground` 加入授权重定向 URI。
3. 打开 [OAuth 2.0 Playground](https://developers.google.com/oauthplayground/)。在设置中选择 **Use your own OAuth credentials**，填写自己的客户端 ID 和密钥。选择 **Offline** 和 **Consent Screen**，在第一步填写 `https://www.googleapis.com/auth/drive.file`，用拥有 5 TB 空间的账号授权。第二步点击 **Exchange authorization code for tokens**，将 **Refresh token** 保存到后端的密钥管理中。 [Drive 权限范围](https://developers.google.com/workspace/drive/api/guides/api-specific-auth)
4. 在后端运行环境设置 `GOOGLE_DRIVE_CLIENT_ID`、`GOOGLE_DRIVE_CLIENT_SECRET` 和 `GOOGLE_DRIVE_REFRESH_TOKEN`。在 `backend` 目录安装依赖后运行下列命令，用同一应用创建专用目录。`drive.file` 可访问应用创建或用户明确交给应用的文件。

   ```sh
   node --input-type=module -e 'import drive from "./lib/googleDrive.js"; const folder = await drive.createFolder("BFBAN Evidence"); console.log(folder.id)'
   ```

5. 将输出设置为 `GOOGLE_DRIVE_FOLDER_ID`。为已有部署的 `backend/config.js` 加上 `googleDrive: { folderId: process.env.GOOGLE_DRIVE_FOLDER_ID }`，参考 `config.example.js`。由后端进程读取四项环境变量，OAuth 凭据只保存在服务器。

## 数据库和部署

- 已有 MySQL 数据库在上线前执行 `backend/migrations/google-drive-storage.sql` 一次。新数据库直接使用 `backend/bfban_2.0.sql`。
- 同时部署新版前端和后端。上传、媒体库和管理请求使用各环境的同一个 BFBAN API 地址。若 API 位于反向代理之后，允许至少 8 MiB 的请求体，并转发 `Content-Range` 和 `Range` 请求头。
- 保留生产配置中的 `services.msGraphAPI`、微软授权缓存及旧服务，即可继续读取或删除历史 OneDrive 文件。数据库迁移把旧记录标为 `onedrive`，原证据地址仍按文件名查询。历史文件的内容继续存放在 OneDrive。只使用 Google Drive 的新部署可以省略微软服务配置。
- 删除 Google Drive 文件会把文件移入 Drive 回收站，同时移除 BFBAN 文件记录并释放站内存储配额。

## Cloudflare Worker 媒体传输

生产 Worker 使用 `media.bfban.com`。旧证据链接继续指向 BFBAN API。对于 Google Drive 文件，API 将读取请求重定向至 Worker，由 Worker 流式返回图片、视频或下载内容。视频支持 `Range`。Worker 每次向 BFBAN 核对记录，删除的文件立即返回 404。OneDrive 历史链接沿用原服务。

1. 为后端和 Worker 生成同一个 32 字节随机密钥，使用无填充 Base64URL 编码。以 `DRIVE_WORKER_KEY` 保存在后端环境和 Worker Secret 中。Google OAuth 客户端、密钥及刷新令牌保存在后端，Worker 接收单次读取所需的访问令牌。
2. 在 `workers/drive-media` 使用 Node.js 22.18 或更新版本执行 `npm ci` 和 `npm test`。确认 Cloudflare CLI 已登录有权管理 `bfban.com` 的账号。将密钥放入 Git 之外的 JSON 或环境文件，通过 `cf deploy --secrets-file /path/to/protected-secrets.json` 部署。
3. 确认 `https://media.bfban.com/health` 返回 `ok`，然后将后端的 `GOOGLE_DRIVE_WORKER_ORIGIN` 设为 `https://media.bfban.com`，并重载后端进程配置。前端上传会拿到 Worker 分片地址，分片传输完成后回到 BFBAN API 核验文件并更新配额。浏览器的 BFBAN 登录令牌只用于 BFBAN API。

配置 Worker 前，现有的同源上传和后端流式读取仍可用于本地测试和回滚。部署前应执行数据库迁移，并确认生产 Google OAuth 刷新令牌有效。Google 外部 OAuth 应用处于测试状态时，令牌会在七天后过期。

## 接口和验收

| 接口 | 行为 |
| --- | --- |
| `GET /api/admin/googleDriveStatus` | 使用 BFBAN `root` 令牌检查目录和写入权限。 |
| `PUT /api/service/upload` | 上传最多 2 MiB 的文件，请求体为原始文件数据。 |
| `POST /api/service/uploadBigFile` | 传入 `{ "data": { "size": 9000000, "mimeType": "video/mp4" } }` 创建分片会话，返回 `uploadUrl`、`chunkSize` 和 `expiredAt`。单文件上限为 2,000,000,000 字节，实际可上传大小还受用户配额约束。 |
| `PUT {uploadUrl}` | 携带 `Content-Range` 和二进制分片，按 `data.nextOffset` 续传。同源地址另带 `x-access-token`。Worker 地址使用会话凭据，完成后须调用返回的 `completeUrl`。 |
| `POST {completeUrl}` | 携带 `x-access-token`，核验已完成的 Worker 上传并写入 BFBAN 媒体库。重复请求返回同一文件。 |
| `GET /api/service/file?filename=…` | 查看图片、播放视频或下载 ZIP。`explain=true` 返回元数据，Google Drive 文件的 `downloadURL` 为站内路径。 |
| `GET /api/service/myFiles`、`POST /api/service/files`、`DELETE /api/service/file` | 查看个人文件、管理员筛选和删除。 |

部署后，用普通账号上传一张图片、一段超过 8 MiB 的视频及一个 ZIP，确认文件出现在 Drive 专用文件夹和站内媒体库。插入图片进行预览，拖动视频进度条，下载 ZIP，并用管理员账号在文件管理中筛选和删除测试文件。已有部署可再打开一条历史 OneDrive 证据链接。
