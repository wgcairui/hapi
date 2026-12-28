import HapiClient
import HapiProtocol
import SwiftUI

/// Keep decisions available even when the chat window hasn't caught up with SSE.
struct PhoneDispatchPanel: View {
    let api: APIClient
    let sessionId: String

    @Environment(\.scenePhase) private var scenePhase
    @State private var status: PhoneStatus?
    @State private var detail: DetailItem?
    @State private var sending = false
    @State private var error: String?
    @State private var generation = 0

    private struct DetailItem: Identifiable {
        let status: PhoneStatus
        let id = UUID()
    }

    var body: some View {
        VStack(spacing: 0) {
            if let status, status.enabled {
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Label("手机调度", systemImage: "point.3.connected.trianglepath.dotted")
                            .font(.headline)
                        Spacer()
                        if sending { ProgressView().controlSize(.small) }
                        Button(status.state == "review" ? "查看差异与验收" : "查看详情") {
                            detail = DetailItem(status: status)
                        }
                    }
                    Text(status.detail).lineLimit(3)
                    if let error { Text(error).foregroundStyle(.red) }
                    if ["idle", "failed", "completed", "denied"].contains(status.state) {
                        Text("发送「派单 项目 模块 任务描述」开始新任务").foregroundStyle(.secondary)
                    }
                    if status.state == "waiting" && status.code != nil {
                        Button("查看并审批") { detail = DetailItem(status: status) }
                            .buttonStyle(.borderedProminent)
                    }
                }
                .font(.footnote)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(12)
                .background(.thinMaterial, in: RoundedRectangle(cornerRadius: 12))
                .padding(.horizontal, 12)
            }
        }
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            while !Task.isCancelled {
                if !sending { await refresh() }
                if status?.enabled == false { return }
                do { try await Task.sleep(for: .seconds(3)) } catch { return }
            }
        }
        .sheet(item: $detail) { item in
            NavigationStack {
                ScrollView {
                    VStack(alignment: .leading, spacing: 16) {
                        Text(item.status.detail).textSelection(.enabled)
                        if let error { Text(error).foregroundStyle(.red) }
                        if status != item.status {
                            Text("任务状态已更新，请关闭后重新查看。")
                        } else if item.status.id != nil, item.status.code != nil {
                            if item.status.state == "waiting" {
                                HStack {
                                    decision("拒绝", item.status)
                                    decision("批准", item.status)
                                }
                            } else if item.status.state == "review" {
                                decision("验收", item.status)
                            }
                        }
                    }.frame(maxWidth: .infinity, alignment: .leading).padding()
                }
                .navigationTitle("调度详情")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("关闭") { detail = nil }
                    }
                }
            }
        }
    }

    private func decision(_ command: String, _ snapshot: PhoneStatus) -> some View {
        Button(command + "本次") {
            guard !sending, let code = snapshot.code, status == snapshot else { return }
            sending = true
            generation += 1
            Task {
                defer { sending = false }
                do {
                    let latest = try await api.phoneStatus(sessionId: sessionId)
                    status = latest
                    guard latest == snapshot else { return }
                    try await api.sendMessage(sessionId: sessionId,
                        .init(text: command + " " + code, localId: UUID().uuidString))
                    await refresh()
                    if status != snapshot { detail = nil }
                    else { error = "未确认操作生效，请核对最新状态。" }
                } catch { self.error = "发送失败，请核对状态后重试。" }
            }
        }
        .buttonStyle(.borderedProminent)
        .tint(command == "拒绝" ? .red : .accentColor)
        .disabled(sending)
    }

    private func refresh() async {
        let request = generation
        do {
            let latest = try await api.phoneStatus(sessionId: sessionId)
            guard !Task.isCancelled, request == generation else { return }
            status = latest
            error = nil
        } catch {
            if !Task.isCancelled { self.error = "暂时无法更新，正在重试。" }
        }
    }
}
