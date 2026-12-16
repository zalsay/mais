import SwiftUI

struct WorkspaceView: View {
  let client: HubClient
  let active: Bool
  let expire: () -> Void

  @State private var nodes: [HubNode] = []
  @State private var expanded: Set<String> = []
  @State private var sessions: [String: [NodeSession]] = [:]
  @State private var loading: Set<String> = []
  @State private var errors: [String: String] = [:]
  @State private var pending: [String: Set<String>] = [:]
  @State private var notice: String?
  @State private var loaded = false
  @State private var retry = 0

  private var api: NodeClient { NodeClient(client: client) }

  var body: some View {
    ScrollView {
      LazyVStack(alignment: .leading, spacing: 14) {
        if !nodes.isEmpty {
          HStack {
            Text("节点").font(.title3.weight(.semibold)).accessibilityAddTraits(.isHeader)
            Spacer()
            MaisStatus(title: "\(nodes.filter(\.online).count) / \(nodes.count) 在线", color: MaisTheme.cyan)
          }
          .padding(.bottom, 2)
        }
        if let notice {
          VStack(alignment: .leading, spacing: 10) {
            Text(notice).font(.footnote).foregroundStyle(MaisTheme.muted)
            Button("重新连接") { retry += 1 }.font(.footnote.weight(.semibold))
          }
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(14)
          .maisPanel()
        }
        if nodes.isEmpty && notice == nil {
          Group {
            if loaded { Text("没有已连接的节点").font(.callout).foregroundStyle(MaisTheme.muted) }
            else { ProgressView() }
          }
          .frame(maxWidth: .infinity)
          .padding(.vertical, 32)
        }
        ForEach(nodes) { node in nodeCard(node) }
      }
      .frame(maxWidth: 560)
      .padding(18)
      .frame(maxWidth: .infinity)
    }
    .background(MaisTheme.canvas)
    .toolbar(.hidden, for: .navigationBar)
    .refreshable {
      await loadNodes()
      for node in nodes where node.online && expanded.contains(node.id) { await load(node) }
    }
    .task(id: active ? retry : nil) {
      if active { await follow() }
    }
  }

  private func nodeCard(_ node: HubNode) -> some View {
    let isExpanded = expanded.contains(node.id)
    let connecting = node.status == "connecting"
    return VStack(alignment: .leading, spacing: 0) {
      Button {
        if isExpanded { expanded.remove(node.id) }
        else { expanded.insert(node.id) }
      } label: {
        HStack(spacing: 11) {
          Image(systemName: "server.rack")
            .font(.system(size: 17, weight: .medium))
            .foregroundStyle(MaisTheme.lavender)
            .frame(width: 38, height: 38)
            .background(MaisTheme.accent.opacity(0.19), in: RoundedRectangle(cornerRadius: 11))
            .accessibilityHidden(true)
          Text(node.displayName).font(.subheadline.weight(.semibold)).lineLimit(2)
          Spacer(minLength: 3)
          MaisStatus(title: node.online ? "在线" : (connecting ? "连接中" : "离线"),
                     color: node.online ? MaisTheme.green : (connecting ? MaisTheme.cyan : MaisTheme.muted))
          Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
            .font(.caption2.weight(.semibold))
            .foregroundStyle(MaisTheme.muted)
        }
        .padding(12)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityHint(isExpanded ? "折叠会话" : "展开会话")

      if isExpanded {
        VStack(alignment: .leading, spacing: 6) {
          sessionRows(node)
        }
        .padding(.horizontal, 10)
        .padding(.bottom, 10)
        .task(id: node.online) {
          if node.online && sessions[node.id] == nil { await load(node) }
        }
      }
    }
    .maisPanel()
  }

  @ViewBuilder
  private func sessionRows(_ node: HubNode) -> some View {
    if !node.online {
      Text("节点离线").font(.footnote).foregroundStyle(MaisTheme.muted).padding(10)
    } else if let error = errors[node.id] {
      Text(error).font(.footnote).foregroundStyle(MaisTheme.muted).padding(.horizontal, 10)
      Button("重试") { Task { await load(node) } }.font(.footnote).padding(10)
    } else if let items = sessions[node.id] {
      if items.isEmpty { Text("暂无会话").font(.footnote).foregroundStyle(MaisTheme.muted).padding(10) }
      ForEach(items) { session in
        NavigationLink {
          ChatScreen(title: session.label, client: client, target: .node(node, session), active: active, expire: expire)
        } label: {
          HStack(spacing: 9) {
            Image(systemName: "text.bubble")
              .font(.footnote)
              .foregroundStyle(MaisTheme.muted)
              .accessibilityHidden(true)
            Text(session.label).font(.subheadline).lineLimit(1)
            Spacer(minLength: 4)
            if pending[node.id]?.contains(session.sessionId) == true {
              MaisStatus(title: "待处理", color: MaisTheme.lavender)
            } else if session.running {
              MaisStatus(title: "运行中", color: MaisTheme.cyan)
            }
            Image(systemName: "chevron.right").font(.caption2.weight(.semibold)).foregroundStyle(MaisTheme.muted)
          }
          .padding(.horizontal, 10)
          .frame(minHeight: 44)
          .background(MaisTheme.inset, in: RoundedRectangle(cornerRadius: 10))
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
      }
    } else {
      ProgressView().padding(10)
    }
  }

  private func follow() async {
    await loadNodes()
    guard !Task.isCancelled, notice == nil else { return }
    do {
      let socket = try client.socket()
      socket.resume()
      defer { socket.cancel(with: .goingAway, reason: nil) }
      try await withTaskCancellationHandler {
        while !Task.isCancelled {
          let message = try await socket.receive()
          try Task.checkCancellation()
          guard let frame = try HubDownlink(message) else { continue }
          await apply(frame)
        }
      } onCancel: {
        socket.cancel(with: .goingAway, reason: nil)
      }
    } catch {
      guard !Task.isCancelled else { return }
      await loadNodes()
      if notice == nil { report(error) }
    }
  }

  private func apply(_ event: HubDownlink) async {
    switch event.type {
    case "hub/node-status":
      guard let node: HubNode = HubDownlink.decode(event.body["node"]) else { return }
      if let index = nodes.firstIndex(where: { $0.id == node.id }) { nodes[index] = node }
      else { nodes.append(node) }
      if !node.online {
        sessions[node.id] = nil
        pending[node.id] = nil
      }
    case "hub/node-removed":
      nodes.removeAll { $0.id == event.serverId }
      sessions[event.serverId] = nil
      pending[event.serverId] = nil
    case "host/session-status":
      guard let id = event.sessionId, let running = event.body["running"] as? Bool,
            let index = sessions[event.serverId]?.firstIndex(where: { $0.id == id }) else { return }
      sessions[event.serverId]?[index].running = running
      if !running { pending[event.serverId]?.remove(id) }
    case "host/session-added", "host/session-removed":
      if expanded.contains(event.serverId), let node = nodes.first(where: { $0.id == event.serverId }) {
        await load(node)
      }
    case "approval/requested", "question/requested":
      if let id = event.sessionId { pending[event.serverId, default: []].insert(id) }
    case "approval/resolved", "question/resolved":
      if let id = event.sessionId { pending[event.serverId]?.remove(id) }
    default:
      break
    }
  }

  private func loadNodes() async {
    do {
      let result = try await api.nodes()
      try Task.checkCancellation()
      nodes = result
      loaded = true
      notice = nil
    } catch { report(error) }
  }

  private func load(_ node: HubNode) async {
    guard node.online, !loading.contains(node.id) else { return }
    loading.insert(node.id)
    errors[node.id] = nil
    defer { loading.remove(node.id) }
    do {
      let result = try await api.sessions(node.id)
      try Task.checkCancellation()
      sessions[node.id] = result
    } catch {
      if (error as? HubFailure)?.status == 401 { expire() }
      else if !Task.isCancelled { errors[node.id] = error.localizedDescription }
    }
  }

  private func report(_ error: Error) {
    if (error as? HubFailure)?.status == 401 { expire() }
    else if !Task.isCancelled { notice = error.localizedDescription }
  }
}
