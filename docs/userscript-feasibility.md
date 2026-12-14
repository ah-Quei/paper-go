# 可行性调研：把 paper-go 的逻辑做成油猴脚本，在浏览器里读 PDF 论文

结论先说：**可行，且代码复用率很高。** 但有一个绕不开的浏览器约束——你**不能**在
Chrome / Firefox 自带的 PDF 阅读器里注入脚本。所以要做的不是"给 PDF 阅读器加侧栏"，
而是"用论文落地页上的按钮，把自己的阅读器接管整页"。

本文记录调研结论、实测数据，以及已经跑通的 PoC 在哪。

---

## 1. 当前代码里有什么可以直接搬

读完 `src/` + `addon/content/panel/` 之后，按"能不能脱离 Zotero 运行"分三类：

| 模块                                                                     | 依赖                                                    | 浏览器可用性                               |
| ------------------------------------------------------------------------ | ------------------------------------------------------- | ------------------------------------------ |
| `src/modules/build-data.ts` (485 行)                                     | 只 import `code-lang.ts`                                | ✅ **纯函数，零改动复用**                   |
| `src/modules/code-lang.ts` (169 行)                                      | 无                                                      | ✅ 纯函数                                   |
| `src/modules/ai-settings.ts` 里的三段提示词                              | 原来和 `getPref` 混在一个文件                            | ✅ 已抽成 `src/modules/ai-prompts.ts`       |
| `addon/content/panel/render.js` 的 `applyTranslationToHtml`              | 依赖 `state` / DOMPurify                                | ✅ 逻辑可移植（约 80 行）                   |
| `panel/translate.js` 的分块协议 + `<block id>` 流式解析                  | 依赖 `state.data.aiConfig`                              | ✅ 逻辑可移植                               |
| `addon/content/panel/theme.js`、`shared.js` 的滚动/高亮                     | 无                                                      | ✅ 大部分可移植                             |
| `src/modules/mineru-client.ts`                                           | `Zotero.HTTP` + `IOUtils` + `PathUtils`                 | ⚠️ 逻辑照搬，传输层必须换 `GM_xmlhttpRequest` |
| `src/modules/zip-cache.ts`                                               | `nsIZipReader` + `IOUtils` + `DataDirectory`            | ❌ 换成浏览器 ZIP 解压（见 §3）             |
| `src/modules/reader-overlay.ts` (743 行)                                 | **Zotero reader 内部结构** + `Components.utils` Xray 桥 | ❌ 完全不能用                               |
| `src/modules/reader-window.ts` (736 行)                                  | `Zotero.Reader` / `ItemPaneManager`                     | ❌ 完全不能用                               |
| `src/modules/reader-panel.ts`、`paper-store.ts`、`paper-translation-cache.ts` | Zotero item / 磁盘                                     | ❌ 换成内存 + GM 存储                       |

一句话：**数据处理和提示词 100% 可复用，Zotero 集成层 0% 可复用。**

这也是仓库自己的既有结论——`1b92a28` 提交删掉了 5286 行的 standalone viewer，
`docs/CONTRIBUTING.md` 明确写着"Do not reintroduce a standalone dual-pane viewer
stack"。**做油猴脚本本质上就是把那个 dual-pane 重新写一遍**，只是这次有明确的
第二个运行环境，值得把它做成 `userscript/` 独立目录而不是塞回 `addon/`。

---

## 2. 三个卡点，实测确认

### 2.1 无法注入浏览器内置 PDF 阅读器（最关键）

用 headless Chrome 打开 `http://127.0.0.1:8770/paper.pdf`，CDP 的 target 列表是：

```
page    http://127.0.0.1:8770/paper.pdf
iframe  chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html   ← 真正的 PDF UI
iframe  http://127.0.0.1:8770/paper.pdf
```

PDF 界面是一个 `chrome-extension://` 扩展页。**内容脚本（包括油猴）不会被注入到
`chrome-extension://` 和 `resource://pdf.js/` 里**，这是浏览器层面的限制，不是权限
配置问题。Firefox 同理（`resource://pdf.js/web/viewer.html`，`pdf.js` 白名单之外
不注入）。

所以产品形态必须是：

```
论文落地页（arxiv / ACM / IEEE / OpenReview …）
   └─ 油猴注入一个悬浮按钮「PaperGo 阅读」
        └─ 点击后：MinerU 解析 → 整页接管，自己用 pdf.js 渲染 PDF + 分栏正文
```

`@match` 只覆盖论文站点 + 一个"输入 PDF 链接"的菜单命令，**不要** `https://*/*`：
既能避免"访问所有网站"的吓人授权，也避免误触发付费的 MinerU 任务。

### 2.2 MinerU 的 CORS 只对自己域名开放

实测（`OPTIONS` 预检 + `Origin` 伪造）：

```
Origin: https://mineru.net          → 200  access-control-allow-origin: https://mineru.net
Origin: https://arxiv.org           → 403  Invalid CORS request
```

结果 ZIP 的 CDN `cdn-mineru.openxlab.org.cn` 同样：`Origin: mineru.net` 有
`Access-Control-Allow-Origin`，`Origin: arxiv.org` 什么都没有。**页面里直接 `fetch`
一定失败**，必须走 `GM_xmlhttpRequest`（Tampermonkey 的后台发出，不受页面 CORS 限制）。

顺带确认了 API 形态（`mineru.net/apiManage/docs`）：

| 模式     | 端点                                                                                        | 备注                                    |
| -------- | ------------------------------------------------------------------------------------------- | --------------------------------------- |
| URL 模式 | `POST /api/v4/extract/task` `{url, model_version}` → `GET /api/v4/extract/task/{task_id}`     | 服务端自己去下 PDF，**不需要上传**       |
| 文件模式 | `POST /api/v4/file-urls/batch` → `PUT <pre-signed URL>` → `GET /api/v4/extract-results/batch/{id}` | 无 `Content-Type` 头（签名要求）         |
| 轻量模式 | `POST /api/v1/agent/parse/url`（**免 token**，IP 限频）                                       | 只回 `markdown_url`，没有 bbox/layout ❌ |

轻量模式因为没有 `layout.json`，做不了 bbox 联动，PoC 里没用它；但对"只要 Markdown"
的场景是个免费入口，值得记一笔。

### 2.3 LLM 端点的 CORS 差异很大

| 端点                          | 预检结果                                          |
| ----------------------------- | ------------------------------------------------- |
| `api.deepseek.com`            | ✅ `access-control-allow-origin: <请求的 Origin>`  |
| `api.siliconflow.cn`          | ✅ `*`                                            |
| `openrouter.ai`               | ✅ `*`                                            |
| `api.openai.com`              | ❌ 预检无响应（浏览器 fetch 会被拦）               |

所以翻译同样走 `GM_xmlhttpRequest`，不要指望 `fetch` 通吃。

---

## 3. 已验证的技术选型

### 3.1 ZIP 解压：不需要第三方库

MinerU 的结果包是标准 deflate ZIP。`DecompressionStream("deflate-raw")` 在
Chrome 80+ / Firefox 113+ / Safari 16.4+ 都有，所以 `userscript/src/zip.ts`
自己写了一个 ~110 行的读取器（EOCD → 中央目录 → 本地头 → `deflate-raw`）：

```
真实结果包（2.25 MB，24 个条目）：解压 30 ms
content_list.json 264 blocks / layout.json 15 页 / images 20 张
```

相比引入 JSZip/fflate（~100KB 级），这个方案让脚本保持**单文件、零运行时依赖**。

### 3.2 样式注入：用 `adoptedStyleSheets` 而不是 `<style>`

出版社站点（IEEE / Elsevier / Springer）普遍发 `style-src 'self'` 的 CSP。实测在
带 `Content-Security-Policy: style-src 'self'` 的页面上：

```
document.head.appendChild(<style>)  → 控制台报 CSP violation，样式不生效
new CSSStyleSheet() + adoptedStyleSheets → 正常生效（不受 style-src 约束）
```

`installStyles()` 先试 constructed stylesheet，失败再退回 `<style>`，两条路都测过。

### 3.3 PDF 渲染：pdf.js 3.11.174（脚本自己带）

`@resource` 声明 worker（`GM_getResourceURL` 拿 blob URL，避免重复下载、也规避
`worker-src` CSP）；主库在需要时才注入 `<script>`。整页接管时把
`document.documentElement` 标记 `papergo-active` 隐藏浏览器自带 UI。

---

## 4. PoC 实测

代码在 `userscript/`，构建产物 `userscript/build/papergo.user.js`（单文件 ~95 KB）。

验证方式：headless Chrome + CDP 驱动，真实数据来自本机 Zotero 缓存
（`~/Zotero/mineru-viewer-cache/1054488_1778551220`，15 页 / 228 blocks / 14 组 merge pair）。

| 环节                                        | 结果                                                       |
| ------------------------------------------- | ---------------------------------------------------------- |
| 落地页注入悬浮按钮（arxiv abs）              | ✅ `P aperGo 阅读` 出现                                     |
| ZIP 解压 + PAPER_DATA 组装（浏览器内）       | ✅ 228 blocks / 12 张图 / 32 ms                            |
| pdf.js 渲染 15 页                            | ✅ 全部 canvas 有内容                                       |
| bbox 覆盖层                                  | ✅ 228 个 box，坐标与 PDF 页对齐                            |
| 块 ↔ PDF 双向联动                            | ✅ 点块 → PDF 滚动 + 高亮；点 box → 面板滚动                |
| merge-pair 联动高亮                          | ✅ 抽出一段被 MinerU 合并的段落时，两处 box 同时着色        |
| KaTeX                                        | ✅ 57 个公式（含 `$70.5\%$` 这类百分号）                    |
| 图片（blob URL）                             | ✅ 12 张全部渲染                                            |
| AI 翻译（mock SSE 流式端点）                 | ✅ 214 块流式替换，结构（标题/列表/图注）保留               |
| 真实译文回放（Zotero 那份中文缓存）          | ✅ 207 块套用，图片/表格结构未被破坏                        |
| strict CSP 页面                              | ✅ 界面正常、214 blocks、57 公式                            |

截图（`userscript/screenshots/`）：

- `01-reading.png` — 左 PDF（含 merge-pair 双框高亮）+ 右结构化正文
- `02-translated.png` — 中文视图，公式/图注/标题层级都保留
- `03-settings.png` — 设置面板（MinerU token + AI 配置）

---

## 5. 与 Zotero 插件的关系

不冲突，可以共存，而且**提示词与分块协议保持单一来源**：

```
src/modules/ai-prompts.ts        ← 新增：提示词常量（无依赖）
        ├─ src/modules/ai-settings.ts     （插件 re-export，行为不变）
        └─ userscript/src/translate.ts    （油猴直接 import）
```

`build-data.ts` / `code-lang.ts` 也是被两个 bundle 共同 import，
所以**同一篇论文在 Zotero 和浏览器里渲染出的 HTML 是同一份代码产生的**。
这点已经有测试兜底（`userscript/test/run.mjs`，esbuild 打包后跑真模块）。

翻译缓存在两边格式一致（`contentHash + modelId + promptHash`），但存储位置不同
（插件写 `<cacheDir>/translation_cache.json`，油猴写 `GM_setValue`），暂不互通。

---

## 6. 已知限制

1. **必须从落地页点按钮**，不能"打开 PDF 就自动解析"——见 §2.1。
2. **付费**：MinerU 每个 URL 解析都烧额度（免费额度按页计）。PoC 用 URL 作为
   缓存键，命中就直接复用 ZIP（`GM_setValue`，单个 ≤6MB，最多 12 份）。
3. **扫描版 PDF** 需要开 OCR（设置里有开关），否则 MinerU 出不来文字层。
4. **没有 Zotero 的文献库能力**：不存条目、不联 PDF 注释，只是一个阅读器。
5. **翻译缓存不跨设备**（GM 存储是本地的）。
6. **`@match` 是白名单**：新站点需要加一行；也可以加"输入 PDF 链接"菜单命令兜底。

---

## 7. 建议的落地顺序

如果要继续做，按这个顺序推进最省事：

1. **先补齐面板交互**：块右键菜单（复制原文/译文、跳到该页）、滚动联动开关。
   （页眉/页脚/页码不需要处理：`build-data.ts` 对 `header`/`footer`/`page_number`
   返回空 HTML 并跳过，实测 264 个 content_list 条目只产出 228 个 block。）
2. **缓存层**：把 ZIP 缓存换成 IndexedDB（`GM_setValue` 是字符串，base64 后
   体积 +33%，且同步读取会卡）。
3. **多站点适配**：给 `findPdfLink()` 加站点特例（IEEE 的 `stamp/stamp.jsp?tp=&arnumber=`、
   ACM 的 `doi/pdf/`），目前靠 `<meta name="citation_pdf_url">` 和 `/pdf/` 路径。
4. **可选的正交能力**：把"输入 PDF 链接"做成主入口之一，弱化对站点适配的依赖。
5. **发布**：单文件脚本可以直接发 Greasy Fork；版本号跟 `package.json` 走。

---

## 8. 怎么跑起来

```bash
# 一次性：下载 demo 需要的第三方库（pdf.js / DOMPurify）
npm run userscript:vendor

# 构建单文件脚本
npm run userscript:build          # → userscript/build/papergo.user.js

# 构建 + 本地 demo（含真实 MinerU 结果的 data.json）
npm run userscript:demo           # → userscript/build/demo/index.html
python3 -m http.server 8781 -d userscript/build/demo

# 单元测试（ZIP 读取 + 翻译分块）
npm run userscript:test
```

安装：Tampermonkey / Violentmonkey → 新建脚本 → 粘贴
`userscript/build/papergo.user.js` → 在 arxiv 论文页点右下角「PaperGo 阅读」→
首次弹出设置填 MinerU Token。

重新生成 demo 数据（用本机 Zotero 缓存）：

```bash
node userscript/demo/make-demo.mjs ~/Zotero/mineru-viewer-cache/<hash>
```
