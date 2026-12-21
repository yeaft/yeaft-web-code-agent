# Agent npm 发布

`v<major>.<minor>.<patch>` 触发 Dev Release。测试通过后，`pack-agent` 在独立暂存目录中构建主包（Agent、CLI bundle、本地 Server / Web）和六个平台包，检查实包后作为同一份制品上传。当前启用 `https://pkg.yeaft.com/`，npmjs 发布任务暂停。Docker 发布不依赖 npm 任务。`release-*` 流程不变。

## 发布权限

- npmjs 重新启用前，确认 GitHub Actions Secret `NPM_TOKEN` 对下列七个包均有发布权限。
- Verdaccio 使用独立 Secret `YEAFT_NPM_TOKEN`，不要复用 npmjs 凭据。保持禁止自助注册，只授予专用账号 `webchat-agent-publisher` 对以下七个精确包名的发布权限，不授权撤包。首次发布前由管理员核对实际 ACL，不能用 `@yeaft/*` 代替：
  - `@yeaft/webchat-agent`
  - `@yeaft/tools-linux-x64`、`@yeaft/tools-linux-arm64`
  - `@yeaft/tools-darwin-x64`、`@yeaft/tools-darwin-arm64`
  - `@yeaft/tools-win32-x64`、`@yeaft/tools-win32-arm64`
- Verdaccio 的精确包规则必须在 `"@*/*"` / `"**"` 前面。此规则允许匿名读取，设置 `proxy: []`，使负责 Agent 版本和 `latest` 的元数据不再从 npmjs 同步。保留已有存储卷。其他包继续代理 npmjs，但镜像规则不应授予 `$authenticated` 写权限，否则专用账号也能发布其他包。
- Verdaccio 的 `max_body_size` 应留出足够空间：npm 把 `.tgz` 作为 base64 嵌在 JSON 内上传，约需 4/3 倍包体积外加元数据。当前约 12 MB 的包使用 `25mb`；反向代理的限制也必须足够大。
- 轮换凭据时，把 Verdaccio 新凭据直接写入 `YEAFT_NPM_TOKEN`，不要把 token 打到日志、写进仓库或复用于其他域名。

## 验证及重试

从上游归档提取工具前校验 SHA-256，打包和运行时再核对 `agent/yeaft/cli-platforms.js` 的二进制摘要。调整版本、许可证或包布局时同步更新摘要及独立的 `toolsVersion`。不能覆盖已发布版本。普通源码 `npm pack` 不等同于 tag 工作流：后者在 `prepack` 后运行 `scripts/stage-agent-packages.mjs`，只替换暂存副本的 `yeaft/cli.js` 并向暂存清单注入可选依赖，不改源码和开发依赖锁。

先验证或发布全部平台包，任一个失败都会阻止主包发布。重试时按版本比较 registry 的 `dist.integrity`，完全匹配则复用；不一致时停止，排查后提升工具包版本。已成功的部分平台包保留，不撤包。主包回退通过新 tag 恢复已验证的清单和入口，不改旧 tag。

```sh
npm view @yeaft/webchat-agent@latest version --registry=https://pkg.yeaft.com/
npm view @yeaft/webchat-agent@<版本> dist.integrity --registry=https://pkg.yeaft.com/
npm view @yeaft/tools-linux-x64@<工具包版本> dist.integrity --registry=https://pkg.yeaft.com/
```

两路均成功时，同一版本的 `dist.integrity` 应一致。一路失败时，整次 Actions run 标红，但另一边和 Docker 上已经发布的产物不受影响。修复失败源后优先使用 **Re-run failed jobs**。重跑全部任务或手动 dispatch 也只能复用原始 tag push 的 `agent-npm-package`；两路按同一个 artifact ID 下载，发布前校验 SHA-512。若原制品未生成、已过期或无法唯一确定，就停止 npm 发布，改用下一个 tag，不重打旧版本。

若某路上传已提交但回执丢失，重试只在该路的包完整性和 `latest` 都匹配时报告成功，不覆盖版本或主动重写标签。Dev Release 的发布门禁仍要求 tag、远端 `main` 与 checkout 指向同一提交；`main` 已前进时用下一个正规 tag 发布，不移动旧 tag。

本地源上的新 Agent 包不依赖 npmjs 在线。首次安装时，尚未缓存的第三方依赖仍需要上游可用；这不是全离线安装。
