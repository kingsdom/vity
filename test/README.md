# 验证脚本

不需要手机，在电脑上把原型的关键链路跑一遍。

## e2e.js：网页方案 A / A2 端到端

在本机起一个 PeerJS 配对服务器，用真实的 WebRTC 库（libwebrtc）把 1 台“iPad”页面和 2 台“手机”页面连起来，页面代码原样运行，只模拟传感器事件。检查：

- 配对、局域网直连、快速通道（不重传）是否打开，往返时间和对时后的单程时间
- 挥拍一局、摇晃竞速一局、手机打分、记录
- 人为给手机到 iPad 加 40–80ms 延迟，A2 补偿后的判定偏差和按收到时刻判定的差值
- 手机停止发包（模拟锁屏）后 iPad 是否移除它；iPad 消失后手机是否提示

```
cd test && npm install && npm run e2e
```

## camera_replay.js：方案 C 的挥拍判定

`frames.json` 是用仓库里的姿态模型（pose_landmarker_lite）在 MediaPipe 官方示例照片上逐帧跑出来的关键点（由 `dump_landmarks.py` 生成）。脚本把它们回放给 `camera.js` 原样的判定代码，看四种情况：全身静止、全身整体横移、半身入镜、全身加一次快速挥手。期望只有最后一种判为挥拍。

```
cd test && npm install && npm run camera
```

## 这些脚本验证不了的

- iPhone Safari 的动作传感器权限弹窗、真实采样率和传感器到屏幕的延迟：要用 240fps 慢动作实测（见上层 README）。
- iPad Safari 上 MediaPipe 用 GPU 的实际帧率和识别延迟。
- 真实 Wi‑Fi 的抖动和丢包。
- `native/` 的 Swift 代码：需要 Mac 上的 Xcode 编译。
