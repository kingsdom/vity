# 方案 D：原生 App（草稿，未编译）

这两个文件是**还没编译过的 Swift 草稿**，需要一台装了 Xcode 的 Mac 才能装到设备上。
它们和网页版用同一套消息格式，iPad 上的游戏画面、计分和延迟统计直接沿用网页 `host.html`。

| 文件 | 装在哪 | 做什么 |
|---|---|---|
| `MotionHost/MotionHostApp.swift` | iPad | 全屏网页 `host.html?native=1` + 局域网 UDP 服务（Bonjour 名 `_tg0motion._udp`，端口 47800） |
| `MotionPad/MotionPadApp.swift` | 每台 iPhone | CoreMotion 100Hz，手机上判断挥拍/猛晃，UDP 发给 iPad |

## 和网页方案比，省掉了什么

- 不需要公共信令服务器配对，也不走 WebRTC，打开就自动找到同一 Wi‑Fi 下的 iPad。
- 手机传感器从 Safari 的约 60Hz 提到 100Hz，挥拍时刻最多早 6ms 左右被发现。
- 多了一跳：iPad 原生层把消息交给网页（主线程 `evaluateJavaScript`），通常 1–3ms。
- 预期：比网页版 A2 再快几毫秒到十几毫秒，主要差在传感器采样率；需要真机实测确认。

## 在 Mac 上装起来（大约 20 分钟）

1. Xcode → New Project → iOS App，名字 `MotionHost`，界面选 SwiftUI。删掉自动生成的两个 Swift 文件，把 `MotionHostApp.swift` 拖进去。
2. 打开 `MotionHostApp.swift`，把 `HOST_URL` 改成网页版 `host.html` 的地址（后面保留 `?native=1`）。
3. 在 target 的 Info 里加三项：
   - `NSLocalNetworkUsageDescription`：用于发现和连接同一 Wi‑Fi 下的体感手柄
   - `NSBonjourServices`：数组，一项 `_tg0motion._udp`
4. 同样新建 `MotionPad` 项目，拖入 `MotionPadApp.swift`，Info 里加：
   - `NSMotionUsageDescription`：用来识别挥拍和摇晃
   - `NSLocalNetworkUsageDescription`、`NSBonjourServices`（同上）
5. Signing 里选你的 Apple ID（免费账号也能装到自己的设备，7 天后要重新装；付费开发者账号 99 美元/年可以一年一次，还能用 TestFlight 发给家人）。
6. 插线装到 iPad 和 iPhone。第一次打开会弹“允许查找本地网络设备”，选允许。

## 已知还没做的

- 没编译过，可能有小的语法或 API 版本问题，第一次编译需要顺手修。
- UDP 丢包不重发：动作事件只发一次，丢了就丢了（局域网里很少丢）；需要时可以连发两次靠 `seq` 去重。
- 只支持一台 iPad 宿主；手机会连第一台找到的 iPad。
