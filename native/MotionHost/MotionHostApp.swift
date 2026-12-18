// 方案 D · iPad 原生宿主 App（草稿，未编译，需要在 Mac 上用 Xcode 打开）
//
// 做的事：
// 1. 全屏 WKWebView 打开网页版 host.html?native=1，游戏画面、计分、延迟统计全部沿用网页。
// 2. 在局域网开一个 UDP 端口，并用 Bonjour 广播 _tg0motion._udp，iPhone 手柄 App 自动找到它。
// 3. 收到的 UDP 消息原样交给网页里的 window.nativeInput；网页要发给手机的消息经
//    webkit.messageHandlers.motion 回到这里，再用 UDP 发回对应手机。
//
// 和网页方案的区别：不需要公共信令服务器，不走 WebRTC，手机侧是原生 CoreMotion（100Hz）。

import SwiftUI
import UIKit
import WebKit
import Network

// 改成你自己的 GitHub Pages 地址；也可以把网页文件拖进 App 里从本地加载。
let HOST_URL = URL(string: "https://kingsdom.github.io/vity/host.html?native=1")!
let SERVICE_TYPE = "_tg0motion._udp"
let UDP_PORT: NWEndpoint.Port = 47800

@main
struct MotionHostApp: App {
    var body: some Scene {
        WindowGroup { HostView().ignoresSafeArea() }
    }
}

struct HostView: UIViewRepresentable {
    func makeCoordinator() -> Bridge { Bridge() }

    func makeUIView(context: Context) -> WKWebView {
        let cfg = WKWebViewConfiguration()
        cfg.allowsInlineMediaPlayback = true
        cfg.mediaTypesRequiringUserActionForPlayback = []
        cfg.userContentController.add(context.coordinator, name: "motion")
        let web = WKWebView(frame: .zero, configuration: cfg)
        if #available(iOS 16.4, *) { web.isInspectable = true }   // Mac 上 Safari 可调试
        context.coordinator.web = web
        context.coordinator.start()
        web.load(URLRequest(url: HOST_URL))
        UIApplication.shared.isIdleTimerDisabled = true
        return web
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {}
}

/// UDP 服务端 + 网页桥。每台手机是一条 NWConnection，用一个短 id 区分。
final class Bridge: NSObject, WKScriptMessageHandler {
    weak var web: WKWebView?
    private var listener: NWListener?
    private var peers: [String: NWConnection] = [:]
    private var lastSeen: [String: Date] = [:]
    private let queue = DispatchQueue(label: "udp", qos: .userInteractive)

    func start() {
        do {
            let params = NWParameters.udp
            params.serviceClass = .interactiveVoice      // 请求低延迟的 Wi‑Fi 队列
            let l = try NWListener(using: params, on: UDP_PORT)
            l.service = NWListener.Service(name: "体感 iPad", type: SERVICE_TYPE)
            l.newConnectionHandler = { [weak self] c in self?.accept(c) }
            l.start(queue: queue)
            listener = l
        } catch {
            print("UDP listener failed: \(error)")
        }
        // 3 秒没收到某台手机的包，就当它离开了
        Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in self?.reap() }
    }

    private func accept(_ c: NWConnection) {
        let id = String(UUID().uuidString.prefix(8))
        peers[id] = c
        lastSeen[id] = Date()
        c.start(queue: queue)
        receive(id, c)
    }

    private func receive(_ id: String, _ c: NWConnection) {
        c.receiveMessage { [weak self] data, _, _, err in
            guard let self else { return }
            if let data {
                self.lastSeen[id] = Date()
                self.forward(id, data)
            }
            if err == nil { self.receive(id, c) } else { self.drop(id) }
        }
    }

    /// 把一条 JSON 交给网页。数组 = 快速消息；{"t":"join"} = 加入；其他对象 = 控制消息。
    /// 先解析再重新序列化：同一 Wi‑Fi 里任何设备都能往这个端口发包，不能把收到的文本原样拼进 JavaScript。
    private func forward(_ id: String, _ data: Data) {
        guard let obj = try? JSONSerialization.jsonObject(with: data),
              obj is [Any] || obj is [String: Any],
              let clean = try? JSONSerialization.data(withJSONObject: obj),
              let json = String(data: clean, encoding: .utf8) else { return }
        let js: String
        if obj is [Any] {
            js = "nativeInput.fast('\(id)',\(json))"
        } else if (obj as? [String: Any])?["t"] as? String == "join" {
            js = "nativeInput.join('\(id)')"
        } else {
            js = "nativeInput.ctrl('\(id)',\(json))"
        }
        // WKWebView 只能在主线程调用；这一跳通常 1–3ms，是原生方案额外的开销
        DispatchQueue.main.async { self.web?.evaluateJavaScript(js, completionHandler: nil) }
    }

    /// 网页 → 手机
    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any],
              let id = body["id"] as? String,
              let c = body["c"],
              let data = try? JSONSerialization.data(withJSONObject: c) else { return }
        queue.async { self.peers[id]?.send(content: data, completion: .idempotent) }
    }

    private func reap() {
        let now = Date()
        queue.async {
            for (id, t) in self.lastSeen where now.timeIntervalSince(t) > 3 { self.drop(id) }
        }
    }

    private func drop(_ id: String) {
        guard let c = peers.removeValue(forKey: id) else { return }
        lastSeen[id] = nil
        c.cancel()
        DispatchQueue.main.async { self.web?.evaluateJavaScript("nativeInput.leave('\(id)')", completionHandler: nil) }
    }
}
