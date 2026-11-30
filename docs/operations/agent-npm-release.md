# Agent npm 双源发布

`v<major>.<minor>.<patch>` 触发 Dev Release。测试通过后，`pack-agent` 从 tag 对应的提交生成一个 `.tgz`，包含 Agent 和本地运行所需的 Server / Web 文件。npmjs 和 `https://pkg.yeaft.com/` 分别下载并发布同一个制品，互不等待，Docker 发布也不依赖这两个任务。`release-*` 的 Docker / GitHub Release 流程不变。

## 发布权限

- npmjs 使用 GitHub Actions Secret `NPM_TOKEN`，需要有 `@yeaft/webchat-agent` 的发布权限。
- Verdaccio 使用独立 Secret `YEAFT_NPM_TOKEN`，不要复用 npmjs 凭据。保持禁止自助注册，只授予专用账号 `webchat-agent-publisher` 对 `@yeaft/webchat-agent` 的发布权限，不授权撤包。两个任务的 npm 凭据各自绑定目标 registry。
- Verdaccio 的精确包规则必须在 `"@*/*"` / `"**"` 前面。此规则允许匿名读取，设置 `proxy: []`，使负责 Agent 版本和 `latest` 的元数据不再从 npmjs 同步。保留已有存储卷。其他包继续代理 npmjs，但镜像规则不应授予 `$authenticated` 写权限，否则专用账号也能发布其他包。
- Verdaccio 的 `max_body_size` 应留出足够空间：npm 把 `.tgz` 作为 base64 嵌在 JSON 内上传，约需 4/3 倍包体积外加元数据。当前约 10 MB 的包使用 `25mb`；反向代理的限制也必须足够大。
- 轮换凭据时，把 Verdaccio 新凭据直接写入 `YEAFT_NPM_TOKEN`，不要把 token 打到日志、写进仓库或复用于其他域名。

## 验证及重试

```sh
npm view @yeaft/webchat-agent@latest version --registry=https://pkg.yeaft.com/
npm view @yeaft/webchat-agent@<版本> dist.integrity --registry=https://pkg.yeaft.com/
npm view @yeaft/webchat-agent@<版本> dist.integrity --registry=https://registry.npmjs.org/
```

两路均成功时，同一版本的 `dist.integrity` 应一致。一路失败时，整次 Actions run 标红，但另一边和 Docker 上已经发布的产物不受影响。修复失败源后优先使用 **Re-run failed jobs**。重跑全部任务或手动 dispatch 也只能复用原始 tag push 的 `agent-npm-package`；两路按同一个 artifact ID 下载，发布前校验 SHA-512。若原制品未生成、已过期或无法唯一确定，就停止 npm 发布，改用下一个 tag，不重打旧版本。

若某路上传已提交但回执丢失，重试只在该路的包完整性和 `latest` 都匹配时报告成功，不覆盖版本或主动重写标签。Dev Release 的发布门禁仍要求 tag、远端 `main` 与 checkout 指向同一提交；`main` 已前进时用下一个正规 tag 发布，不移动旧 tag。

本地源上的新 Agent 包不依赖 npmjs 在线。首次安装时，尚未缓存的第三方依赖仍需要上游可用；这不是全离线安装。
