# 11 · 开发、验证与故障定位

> 本文按当前仓库的 `package.json`、`README.md` 和各子项目测试入口整理。命令在项目根目录 `E:\JAVA\yukino-companion` 的 PowerShell 中运行；具体硬件、模型与第三方服务需要另行准备。历史测试结果不能代表本机或当前代码已通过。

## 1. 先选对运行入口

| 目的 | 命令 | 能验证什么 |
| --- | --- | --- |
| 安装锁文件依赖 | `npm ci` | 安装项目锁定的 Node 依赖，会重建 `node_modules`；已有依赖时按需执行 |
| 浏览器开发预览 | `npm run dev:web` | React/CSS、网页交互；没有真正 Electron IPC 或本地推理 |
| 桌面开发 | `npm run dev:desktop` | Electron 窗口、preload 桥和主进程；本地模型仍需资源 |
| 本地账号服务 | `npm run api:dev` | 开发版官网、API 和测试收件箱；会先运行开发密钥生成脚本 |
| 桌面连接本地 API | `$env:YUKINO_API_BASE = "http://127.0.0.1:8787"`，再运行 `npm run dev:desktop` | 在该终端进程环境中使用本地 API |

开发命令的前置钩子会准备 UI 图片和壁纸；桌面开发还会构建动作编辑器。全新检出可能缺少大文件，资源准备失败应先阅读仓库 `docs/LOCAL_DEVELOPMENT.md` 和项目 README，不要以为启动页面就代表模型可用。开发数据目录与正式安装版隔离，具体以该开发文档及当前代码为准。

## 2. 按改动选择验证

| 改动 | 可从这里开始 | 限制 |
| --- | --- | --- |
| 一般桌面与共享逻辑 | `npm test` | 自动运行 `pretest` 准备角色和壁纸；不等于真实 GUI 或硬件验收 |
| 开发启动链 | `npm run test:dev` | 只覆盖对应测试 |
| 账号 API | `npm run api:test` | 服务端测试；真实邮件、网络及部署需另验 |
| 桌面账号 | `npm run test:account` | 账号相关 Node 测试；浏览器流程另有 `npm run qa:account` |
| 官网浏览器流程 | 先启动 `npm run api:dev`，另开终端运行 `npm run qa:site` | 需要本地服务和对应浏览器环境 |
| 动作编辑器 | `npm --prefix motion-studio test` | 子项目单测；浏览器、桌面 QA 分别见子项目 `package.json` |
| 独立模型服务 | 按 `model-service/README.md` 安装测试依赖，在 `model-service` 执行 `python -m pytest -q` | 不能代替真实模型和硬件推理 |
| 构建前端与编辑器 | `npm run build` | 会准备角色与 UI 资源；不等于安装包、联网或推理均已验收 |

想定位某个问题时，先运行对应文件的定向测试（例如 `node --test server/test/auth.test.mjs`），通过后再按风险扩大范围。测试会写入临时或构建目录；执行前查看脚本，尤其是资源下载、测试数据重置与 GUI 自动化命令。`npm run api:dev:reset` 的名称就表示重置开发数据，不应当成普通启动命令。

## 3. 一条问题的定位路线

1. **记录现象**：入口（浏览器或 Electron）、触发动作、报错、是否离线、所选服务及设备。不要记录明文密码、Token 或 API Key。
2. **确定边界**：浏览器界面先看 `src/main.jsx`；桌面调用看 `electron/preload.cjs` 和 `electron/main.cjs`；账号请求看 `electron/account-client.cjs` 与 `server/src/app.js`；本地语音、翻译或模型再看对应 worker。
3. **区分准备状态**：资源下载和文件校验、运行库加载、设备选择、真实生成、播放/视觉效果是不同环节。GPU 可检测到不等于模型真的卸载到了 GPU。
4. **复现与最小测试**：用隔离开发数据复现；根据日志找对应测试并先跑定向命令。网络服务或真实硬件没有测到时，明确标记未验证。
5. **核对结果**：记录命令、通过/失败/跳过数量与环境；检查错误路径、取消、离线或重试是否符合功能设计，再做必要的人工界面检查。

## 4. 进阶阅读与练习

- 项目原始入口：`README.md` 的「开发与验证」、`docs/README.md` 和各子项目 README。`docs/LOCAL_DEVELOPMENT.md` 含有带日期的历史说明，阅读时区分历史状态和当前实现。
- 练习 A：从 `src/main.jsx` 找一个 `window.desktop` 调用，沿 preload、IPC handler 和服务实现追到结果，再找到一个对应测试。
- 练习 B：断开开发 API，观察账号相关提示与本地功能；记录实际结果，不预设所有功能都能离线。
- 练习 C：检查一次语音调用的配置、worker 响应和播放过程，分别记录模型加载、合成、播放是否成功。
