# @rainybox/dsh-vision-relay

Make a text-only DSH main model see images.

When the active route does not declare `image` input, DSH replaces every image block with
`[image omitted because this model accepts text only; attachment sha256:xxxxxxxx]` — eight hex chars,
no path, no dimensions, no content. The model is blind.

This plugin hands each image to a vision-capable model that *is* on the machine, and puts the transcript
back into the conversation as a normal user message. Nothing is hard-coded: the vision route is discovered
at runtime from whichever provider declares `inputModalities: ["text","image"]`.

## Why layer 0 (the admission bridge) is needed

Transcribing images is not enough on its own — the image is rejected **before** it enters the session.

| Gate | Location | Test |
| --- | --- | --- |
| Web GUI prompt admission | `dsh-api-session-controller/lib/index.js:917-921` | throws `MODEL_DOES_NOT_SUPPORT_IMAGES` when `llm.resolveModelInfo(...).inputModalities` lacks image |
| ACP capability report | `dsh-acp/lib/index.js:78-84` | same test; failure reports `promptCapabilities.image` as false, so the client never uploads |

Both gates ask **only** `llm.resolveModelInfo`. The request path that actually reaches the adapter uses
`prepared.modelInfo` (from `adapter.prepareCall`) — a different code path. So the plugin rewrites the
returned capability declaration to include `image`, the image lands in the session, and what the model
receives is unchanged: still the eight-char placeholder, now accompanied by a real transcript.

If no vision model exists in the catalog the bridge installs nothing — no half-configured state.

## Four layers

| Layer | Trigger | Behaviour |
| --- | --- | --- |
| 0. admission bridge | `ctx.inject(["llm"])` | wraps `llm.resolveModelInfo`: adds `image` to the declaration when the main route lacks it and a vision model exists |
| 1. capability probe | `agent/pre-step` | asks the **original** method for the true `inputModalities` (bypassing the bridge, so it cannot fool itself), caches per route |
| 2. auto relay | `agent/pre-step` | transcribes not-yet-relayed images and appends one durable user message starting with `[vision relay]` |
| 3. on-demand re-read | `vision_describe` tool | re-read by eight-char sha256, full `attachmentId`, or a local filesystem path, with an optional follow-up question |

Plus a conditional system-prompt section (`vision-relay`, order 3254). It returns an empty string — zero tokens —
when the main model already sees images or no vision model exists.

## Choosing the vision model

1. Explicit: config `visionModel: "provider/model"`, or the tool argument `model`. No capability check.
2. Automatic: `llm.listProviders()` × `llm.listModels(p)`, filtered to `inputModalities.includes("image")`.
   Ranked by: same provider as the main route first → id containing flash/mini/lite/cheap/small/turbo/fast next → catalog order.
3. None found: silent degradation — no bridge, no prompt section, no calls, no errors. Native behaviour, exactly as before.

## Install

```bash
npm i @rainybox/dsh-vision-relay
```

Then link it into your DSH profile and add it to the bundle stack:

```bash
cd ~/.dsh/profiles/desktop
pnpm add link:~/path/to/dsh-vision-relay
# add "@rainybox/dsh-vision-relay" to dsh.profile.bundles in package.json
pnpm install
```

Restart DSH. The tool `vision_describe` appears, and a text-only main model starts receiving
`[vision relay]` messages right after you paste an image.

## Config

```yaml
- id: '@rainybox/dsh-vision-relay'
  name: '@rainybox/dsh-vision-relay'
  config:
    bridgeAdmission: true    # layer 0; false and a text-only main route still receives no images at all
    autoRelay: true          # false leaves only the vision_describe tool
    maxImagesPerStep: 4      # images auto-transcribed per step; the rest wait for the tool
    timeoutMs: 90000         # per-image transcription timeout
    visionModel: ""          # "provider/model"; empty means scan the catalog
    question: ""             # override the built-in transcription instruction
```

## Known boundaries

- The bridge changes an **admission declaration**, not model capability. The main route still receives only text;
  all image semantics come from the `[vision relay]` message.
- The bridge is process-global: every `llm.resolveModelInfo` call sees the added `image`. The probe and
  `vision_describe` go through the saved original method and are unaffected. Other consumers
  (`dsh-tool-fs` image reads, `dsh-tool-office` rendering, `dsh-subagent` image delivery) therefore treat the
  main route as image-capable — that is the intent: let the content in, then project it as usual.
- Auto relay only handles images in messages claimed by `agent/pre-step`; one image is transcribed once
  (deduplicated by eight-char sha256).
- After a session reload the dedupe set is rebuilt from historical `vision-relay` messages, so nothing is billed twice.
- Disabling the plugin, or setting `bridgeAdmission: false`, restores the original method through `ctx.effect` cleanup.

---

## 中文说明

让纯文本主模型"看见"图片。主路由不声明 image 输入时，DSH 会把每个 image block 换成
`[image omitted because this model accepts text only; attachment sha256:xxxxxxxx]` —— 只有 8 位 sha256，
无路径、无尺寸、无内容。本插件用一台能识图的模型把这行占位符换成真正的文字转写。

- 插件名：`@rainybox/dsh-vision-relay`
- 版本：`0.1.1`
- 暴露给 harness 的工具：`vision_describe`
- 视觉模型：运行时从 `llm.listModels()` 里挑声明了 image 的那个，不写死任何名字
- 降级：目录里一个视觉模型都没有时，插件什么也不做，回到原生行为

### 四层机制

| 层 | 触发 | 行为 |
| --- | --- | --- |
| 0. 入站桥 | `ctx.inject(["llm"])` 时 | 包裹 `llm.resolveModelInfo`：主路由模态不含 image 且确有视觉模型可用时，补 `image` 声明 |
| 1. 能力探针 | `agent/pre-step` | 走原始方法查真实 `inputModalities`（绕开桥，避免自我欺骗），缓存在 Map |
| 2. 自动转述 | `agent/pre-step` | 对未转述的图调视觉模型，追加一条 `[vision relay]` 开头的 user 消息（durable） |
| 3. 按需重读 | `vision_describe` 工具 | 按 8 位 sha256 / 完整 attachmentId / 本地路径重新看图或换角度追问 |

另有 system prompt section（`vision-relay`，order 3254）。主模型能识图、或找不到任何视觉模型时返回空字符串 —— 零 token。

### 为什么必须有 0 号层

图在进入会话之前就被两道闸门挡掉了：Web GUI 在提示词入站时（`dsh-api-session-controller/lib/index.js:917-921`）按
`resolveModelInfo` 的模态声明抛 `MODEL_DOES_NOT_SUPPORT_IMAGES`；ACP 在 `initialize` 时（`dsh-acp/lib/index.js:78-84`）
把 `promptCapabilities.image` 报成 false，客户端根本不上传。两道闸门都只问 `resolveModelInfo`，而真正发请求的
`adapterStream` 用的是 `prepared.modelInfo` —— 两条链路不共用。所以桥只改**能力声明**，模型收到的内容一点不变。

### 已知边界

- 桥是全局的：同一进程内所有 `llm.resolveModelInfo` 调用都会看到补上的 image 声明。探针与 `vision_describe`
  走保存下来的原始方法，不受影响。其他消费方（`dsh-tool-fs` 读图、`dsh-tool-office` 渲染、`dsh-subagent` 图片投递）
  因此把主路由当作可读图 —— 这正是本插件想要的：放行内容，内容随后照样被投影成占位符。
- 自动转述只处理 `agent/pre-step` claim 到的新消息里的图片；同一张图只自动转述一次（按 8 位 sha256 去重）。
- 缓存生命周期：能力探测结果与视觉模型目录缓存同生共死 —— `llm/models-updated`、`llm/adapters-updated`、
  插件重新挂载、`llm` 服务换实例，任一发生都整体清空。否则一次 "该路由不接受 image" 的判定会被永久钉住，
  哪怕之后目录里出现了视觉模型也不再转述（0.1.1 修复）。
- 会话恢复后去重集合从历史 `vision-relay` 消息重建，不会重复烧调用。
- 卸载或关闭 `bridgeAdmission` 后，原方法在 `ctx.effect` 清理时被还原。

## License

MIT
