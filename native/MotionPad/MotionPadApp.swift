// 方案 D · iPhone 原生手柄 App（草稿，未编译，需要在 Mac 上用 Xcode 打开）
//
// 做的事：
// 1. 用 Bonjour 在局域网找 iPad 宿主 App（_tg0motion._udp），找到就用 UDP 连上。
// 2. CoreMotion 100Hz 读加速度和角速度，在手机上判断“挥拍 / 猛晃”，和网页手柄同样的阈值。
// 3. 消息格式和网页手柄一样，所以 iPad 那边的游戏、计分、时钟同步、延迟统计都不用改。

import SwiftUI
import UIKit
import CoreMotion
import Network
import QuartzCore

let SERVICE_TYPE = "_tg0motion._udp"
enum T { static let FRAME = 1, PING = 2, PONG = 3, JOLT = 4, TAP = 5, SWING = 6 }

@main
struct MotionPadApp: App {
    @StateObject var pad = Pad()
    var body: some Scene {
        WindowGroup { PadView().environmentObject(pad) }
    }
}

struct PadView: View {
    @EnvironmentObject var pad: Pad
    var body: some View {
        ZStack {
            (pad.flash ? Color.white : pad.color).ignoresSafeArea()
            VStack(spacing: 16) {
                Text(pad.name).font(.largeTitle).bold()
                Text(pad.status).font(.title3)
                Text(pad.hint).multilineTextAlignment(.center).padding()
                Text("传感器 \(Int(pad.hz)) Hz").font(.footnote).opacity(0.7)
                if pad.askRating != nil {
                    Text("刚才跟手吗？").font(.title2)
                    HStack {
                        ForEach(1...5, id: \.self) { v in
                            Button("\(v)") { pad.rate(v) }
                                .font(.title).frame(width: 52, height: 52)
                                .background(Color.black.opacity(0.25)).clipShape(Circle())
                        }
                    }
                }
            }
            .foregroundColor(.black)
        }
        .contentShape(Rectangle())
        .onTapGesture { pad.tap() }
        .onAppear { pad.start() }
    }
}

final class Pad: ObservableObject {
    @Published var status = "正在找 iPad…"
    @Published var name = "体感手柄"
    @Published var color = Color.gray
    @Published var hint = "iPad 上先打开宿主 App"
    @Published var hz: Double = 0
    @Published var flash = false
    @Published var askRating: String? = nil

    private var browser: NWBrowser?
    private var conn: NWConnection?
    private let motion = CMMotionManager()
    private let queue = DispatchQueue(label: "pad", qos: .userInteractive)
    private let motionQueue = OperationQueue()
    private var seq = 0
    private var mode = "lobby"
    private var joltArmed = true, swingArmed = true
    private var lastJolt = 0.0, lastSwing = 0.0, lastT = 0.0
    private var frames = 0

    static func nowMs() -> Double { CACurrentMediaTime() * 1000 }   // 单调时钟，用于和 iPad 对时

    func start() {
        UIApplication.shared.isIdleTimerDisabled = true
        let b = NWBrowser(for: .bonjour(type: SERVICE_TYPE, domain: nil), using: .udp)
        b.browseResultsChangedHandler = { [weak self] results, _ in
            guard let self, self.conn == nil, let r = results.first else { return }
            self.connect(r.endpoint)
        }
        b.start(queue: queue)
        browser = b
        startMotion()
        Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
            guard let self else { return }
            self.hz = Double(self.frames); self.frames = 0
        }
    }

    private func connect(_ ep: NWEndpoint) {
        let params = NWParameters.udp
        params.serviceClass = .interactiveVoice
        let c = NWConnection(to: ep, using: params)
        c.stateUpdateHandler = { [weak self] st in
            DispatchQueue.main.async {
                switch st {
                case .ready: self?.status = "已连上 iPad"
                case .failed, .cancelled:
                    self?.status = "连接断了，正在重找…"; self?.conn = nil
                    // 浏览结果没变化时不会再回调，主动用当前结果重连一次
                    if let r = self?.browser?.browseResults.first { self?.connect(r.endpoint) }
                default: break
                }
            }
        }
        c.start(queue: queue)
        conn = c
        sendObj(["t": "join"])
        // UDP 不保证第一包到达，前几秒每秒再报一次到
        for i in 1...3 { queue.asyncAfter(deadline: .now() + .seconds(i)) { [weak self] in self?.sendObj(["t": "join"]) } }
        receive(c)
    }

    private func receive(_ c: NWConnection) {
        c.receiveMessage { [weak self] data, _, _, err in
            guard let self else { return }
            if let data, let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] { self.onCtrl(obj) }
            if err == nil { self.receive(c) }
        }
    }

    private func onCtrl(_ m: [String: Any]) {
        guard let t = m["t"] as? String else { return }
        switch t {
        case "fast":
            // iPad 发来的测速包：立刻带上本机时间回过去
            if let d = m["d"] as? [Any], (d.first as? Int) == T.PING, d.count >= 3 {
                sendArr([T.PONG, d[1], d[2], Pad.nowMs()])
            }
        case "hello":
            let n = m["name"] as? String ?? ""
            let hex = m["color"] as? String ?? "#888888"
            DispatchQueue.main.async { self.name = n; self.color = Color(hex: hex) }
        case "mode":
            mode = m["m"] as? String ?? "lobby"
            let hints = ["swing": "像拿球拍一样握住，看准时机挥", "race": "使劲上下摇，越快跑越快",
                         "latency": "猛晃一下或点一下屏幕，用慢动作拍下来", "lobby": "等 iPad 开始游戏"]
            DispatchQueue.main.async { self.hint = hints[self.mode] ?? "" }
        case "msg":
            let s = m["text"] as? String ?? ""
            DispatchQueue.main.async { self.hint = s }
        case "round-end":
            let id = m["id"] as? String
            DispatchQueue.main.async { self.askRating = id }
        default: break
        }
    }

    func rate(_ v: Int) {
        if let id = askRating { sendObj(["t": "rate", "v": v, "id": id]) }
        askRating = nil
    }

    func tap() {
        seq += 1
        sendArr([T.TAP, seq, Pad.nowMs()])
        if mode == "latency" { blink() }
    }

    private func blink() {
        DispatchQueue.main.async {
            self.flash = true
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) { self.flash = false }
        }
    }

    // 阈值和网页手柄一致：猛晃 > 6 m/s²，挥拍 > 300°/s；回落到一半才重新上膛
    private func startMotion() {
        guard motion.isDeviceMotionAvailable else { DispatchQueue.main.async { self.status = "这台手机没有运动传感器" }; return }
        motion.deviceMotionUpdateInterval = 1.0 / 100.0
        motionQueue.qualityOfService = .userInteractive
        motion.startDeviceMotionUpdates(to: motionQueue) { [weak self] dm, _ in
            guard let self, let dm else { return }
            let now = Pad.nowMs()
            let ua = dm.userAcceleration, rr = dm.rotationRate
            let a = sqrt(ua.x * ua.x + ua.y * ua.y + ua.z * ua.z) * 9.81
            let r = sqrt(rr.x * rr.x + rr.y * rr.y + rr.z * rr.z) * 180 / .pi
            let dt = self.lastT > 0 ? now - self.lastT : 10
            self.lastT = now
            self.frames += 1
            self.seq += 1
            if a > 6, self.joltArmed, now - self.lastJolt > 300 {
                self.joltArmed = false; self.lastJolt = now
                self.sendArr([T.JOLT, self.seq, now]); if self.mode == "latency" { self.blink() }
            } else if a < 3 { self.joltArmed = true }
            if r > 300, self.swingArmed, now - self.lastSwing > 350 {
                self.swingArmed = false; self.lastSwing = now
                self.sendArr([T.SWING, self.seq, r, now])
            } else if r < 150 { self.swingArmed = true }
            self.sendArr([T.FRAME, self.seq, a, r, dt])
        }
    }

    private func sendArr(_ a: [Any]) {
        guard let c = conn, let data = try? JSONSerialization.data(withJSONObject: a) else { return }
        c.send(content: data, completion: .idempotent)
    }
    private func sendObj(_ o: [String: Any]) {
        guard let c = conn, let data = try? JSONSerialization.data(withJSONObject: o) else { return }
        c.send(content: data, completion: .idempotent)
    }
}

extension Color {
    init(hex: String) {
        var v: UInt64 = 0
        Scanner(string: hex.replacingOccurrences(of: "#", with: "")).scanHexInt64(&v)
        self.init(red: Double((v >> 16) & 0xff) / 255, green: Double((v >> 8) & 0xff) / 255, blue: Double(v & 0xff) / 255)
    }
}
