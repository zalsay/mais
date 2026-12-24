import SwiftUI

struct WorkspaceView: View {
  private struct SessionDestination: Hashable {
    let node: HubNode
    let session: NodeSession
    let title: String
  }

  let client: HubClient
  let active: Bool
  let expire: () -> Void

  @State private var nodes: [HubNode] = []
  @State private var expanded: Set<String> = []
  @State private var sessions: [String: [NodeSession]] = [:]
  @State private var recentBots: [RecentBotRecord] = []
  @State private var joinedBotList: [JoinedBotSession] = []
  @State private var recentExpanded = true
  @State private var joinedExpanded = true
  @State private var recentMutationEpoch = 0
  @State private var openDestination: SessionDestination?
  @State private var loading: Set<String> = []
  @State private var errors: [String: String] = [:]
  @State private var pending: [String: Set<String>] = [:]
  @State private var notice: String?
  @State private var loaded = false
  @State private var retry = 0

  private var api: NodeClient { NodeClient(client: client) }

  private var joinedBots: [String: JoinedBotSession] {
    Dictionary(joinedBotList.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
  }

  private var visibleJoinedBots: [JoinedBotSession] {
    let nodeByID = Dictionary(nodes.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    return joinedBotList.sorted { lhs, rhs in
      let lhsOnline = nodeByID[lhs.serverId]?.online ?? lhs.online
      let rhsOnline = nodeByID[rhs.serverId]?.online ?? rhs.online
      if lhsOnline != rhsOnline { return lhsOnline && !rhsOnline }
      if lhs.canSend != rhs.canSend { return lhs.canSend && !rhs.canSend }
      return lhs.displayName.localizedStandardCompare(rhs.displayName) == .orderedAscending
    }
  }

  private var visibleRecentBots: [RecentBotRecord] {
    let nodeIDs = Set(nodes.map(\.id))
    return recentBots.filter { record in
      if loaded && !nodes.isEmpty && !nodeIDs.contains(record.serverId) { return false }
      if let loadedSessions = sessions[record.serverId],
         !loadedSessions.contains(where: { $0.sessionId == record.sessionId }),
         joinedBots[record.id] == nil {
        return false
      }
      return true
    }
  }

  var body: some View {
    ScrollView {
      LazyVStack(alignment: .leading, spacing: 14) {
        if !visibleRecentBots.isEmpty {
          recentSection
        }
        if !visibleJoinedBots.isEmpty {
          joinedSection
        }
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
    .navigationDestination(isPresented: Binding(
      get: { openDestination != nil },
      set: { presented in
        if !presented {
          openDestination = nil
          Task {
            async let recentRefresh: Void = loadRecentBots()
            async let joinedRefresh: Void = loadJoinedBots()
            _ = await (recentRefresh, joinedRefresh)
          }
        }
      }
    )) {
      if let destination = openDestination {
        ChatScreen(
          title: destination.title,
          client: client,
          target: .node(destination.node, destination.session),
          active: active,
          expire: expire
        )
      }
    }
    .refreshable {
      await loadNodes()
      async let recentRefresh: Void = loadRecentBots()
      async let joinedRefresh: Void = loadJoinedBots()
      _ = await (recentRefresh, joinedRefresh)
      for node in nodes where node.online && expanded.contains(node.id) { await load(node) }
    }
    .task(id: active ? retry : nil) {
      if active { await follow() }
    }
  }

  private var recentSection: some View {
    let items = visibleRecentBots
    return VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 8) {
        Button {
          recentExpanded.toggle()
        } label: {
          HStack(spacing: 11) {
            Image(systemName: "clock.arrow.circlepath")
              .font(.system(size: 16, weight: .medium))
              .foregroundStyle(MaisTheme.lavender)
              .frame(width: 34, height: 34)
              .background(MaisTheme.accent.opacity(0.19), in: RoundedRectangle(cornerRadius: 10))
              .accessibilityHidden(true)
            Text("最近").font(.subheadline.weight(.semibold))
            Text("\(items.count)")
              .font(.caption2.monospacedDigit().weight(.medium))
              .foregroundStyle(MaisTheme.muted)
              .padding(.horizontal, 7)
              .padding(.vertical, 2)
              .background(MaisTheme.inset, in: Capsule())
            Spacer(minLength: 3)
            Image(systemName: recentExpanded ? "chevron.up" : "chevron.down")
              .font(.caption2.weight(.semibold))
              .foregroundStyle(MaisTheme.muted)
          }
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityHint(recentExpanded ? "折叠最近列表" : "展开最近列表")

        Button("清空") {
          clearRecent()
        }
        .font(.caption.weight(.medium))
        .foregroundStyle(MaisTheme.muted)
        .buttonStyle(.plain)
        .accessibilityLabel("清空最近列表")
      }
      .padding(12)

      if recentExpanded {
        VStack(alignment: .leading, spacing: 6) {
          ForEach(items) { record in
            recentRow(record)
          }
        }
        .padding(.horizontal, 10)
        .padding(.bottom, 10)
      }
    }
    .maisPanel()
  }

  private func recentRow(_ record: RecentBotRecord) -> some View {
    let node = nodes.first(where: { $0.id == record.serverId })
    let liveSession = sessions[record.serverId]?.first(where: { $0.sessionId == record.sessionId })
    let title = displayTitle(for: record)
    let subtitle = recentSubtitle(for: record, node: node)
    let isOnline = node?.online ?? joinedBots[record.id]?.online ?? false
    return Button {
      openRecent(record)
    } label: {
      HStack(spacing: 9) {
        Image(systemName: "text.bubble")
          .font(.footnote)
          .foregroundStyle(MaisTheme.lavender)
          .accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 2) {
          Text(title).font(.subheadline).lineLimit(1)
          Text(subtitle).font(.caption2).foregroundStyle(MaisTheme.muted).lineLimit(1)
        }
        Spacer(minLength: 4)
        if pending[record.serverId]?.contains(record.sessionId) == true {
          MaisStatus(title: "待处理", color: MaisTheme.lavender)
        } else if liveSession?.running == true {
          MaisStatus(title: "运行中", color: MaisTheme.cyan)
        } else if !isOnline {
          MaisStatus(title: "离线", color: MaisTheme.muted)
        }
        Image(systemName: "chevron.right").font(.caption2.weight(.semibold)).foregroundStyle(MaisTheme.muted)
      }
      .padding(.horizontal, 10)
      .padding(.vertical, 6)
      .frame(minHeight: 48)
      .background(MaisTheme.inset, in: RoundedRectangle(cornerRadius: 10))
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .contextMenu {
      Button(role: .destructive) {
        removeRecent(record)
      } label: {
        Label("从最近移除", systemImage: "xmark.circle")
      }
    }
  }

  private var joinedSection: some View {
    let items = visibleJoinedBots
    return VStack(alignment: .leading, spacing: 0) {
      Button {
        joinedExpanded.toggle()
      } label: {
        HStack(spacing: 11) {
          Image(systemName: "sparkles")
            .font(.system(size: 16, weight: .medium))
            .foregroundStyle(MaisTheme.lavender)
            .frame(width: 34, height: 34)
            .background(MaisTheme.accent.opacity(0.19), in: RoundedRectangle(cornerRadius: 10))
            .accessibilityHidden(true)
          Text("已加入 Mais Bot 的会话").font(.subheadline.weight(.semibold)).lineLimit(1)
          Text("\(items.count)")
            .font(.caption2.monospacedDigit().weight(.medium))
            .foregroundStyle(MaisTheme.muted)
            .padding(.horizontal, 7)
            .padding(.vertical, 2)
            .background(MaisTheme.inset, in: Capsule())
          Spacer(minLength: 3)
          Image(systemName: joinedExpanded ? "chevron.up" : "chevron.down")
            .font(.caption2.weight(.semibold))
            .foregroundStyle(MaisTheme.muted)
        }
        .padding(12)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityHint(joinedExpanded ? "折叠已加入 Bot 列表" : "展开已加入 Bot 列表")

      if joinedExpanded {
        VStack(alignment: .leading, spacing: 6) {
          ForEach(items) { bot in
            joinedRow(bot)
          }
        }
        .padding(.horizontal, 10)
        .padding(.bottom, 10)
      }
    }
    .maisPanel()
  }

  private func joinedRow(_ bot: JoinedBotSession) -> some View {
    let node = nodes.first(where: { $0.id == bot.serverId })
    let liveSession = sessions[bot.serverId]?.first(where: { $0.sessionId == bot.sessionId })
    let isOnline = node?.online ?? bot.online
    let serverName = node?.displayName ?? bot.serverId
    let subtitle = isOnline
      ? (bot.canSend ? serverName : "\(serverName) · 只读")
      : "\(serverName) · 已离线"
    return Button {
      openJoined(bot)
    } label: {
      HStack(spacing: 9) {
        Image(systemName: "text.bubble")
          .font(.footnote)
          .foregroundStyle(MaisTheme.lavender)
          .accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 2) {
          Text(bot.displayName).font(.subheadline).lineLimit(1)
          Text(subtitle).font(.caption2).foregroundStyle(MaisTheme.muted).lineLimit(1)
        }
        Spacer(minLength: 4)
        if pending[bot.serverId]?.contains(bot.sessionId) == true {
          MaisStatus(title: "待处理", color: MaisTheme.lavender)
        } else if liveSession?.running == true {
          MaisStatus(title: "运行中", color: MaisTheme.cyan)
        } else if !isOnline {
          MaisStatus(title: "离线", color: MaisTheme.muted)
        } else if !bot.canSend {
          MaisStatus(title: "只读", color: MaisTheme.muted)
        }
        Image(systemName: "chevron.right").font(.caption2.weight(.semibold)).foregroundStyle(MaisTheme.muted)
      }
      .padding(.horizontal, 10)
      .padding(.vertical, 6)
      .frame(minHeight: 48)
      .background(MaisTheme.inset, in: RoundedRectangle(cornerRadius: 10))
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
  }

  private func openJoined(_ bot: JoinedBotSession) {
    let node = nodes.first(where: { $0.id == bot.serverId })
      ?? HubNode(serverId: bot.serverId, displayName: bot.serverId, status: "offline", dshCapabilities: nil)
    let session = sessions[bot.serverId]?.first(where: { $0.sessionId == bot.sessionId })
      ?? NodeSession(serverId: bot.serverId, sessionId: bot.sessionId, running: false,
                     title: bot.label, origin: nil, parentSessionId: nil, cwd: nil)
    let prior = recentBots.first(where: { $0.id == bot.id })
    let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
    let record = RecentBotRecord(
      serverId: bot.serverId,
      sessionId: bot.sessionId,
      openedAt: nowMs,
      title: session.title ?? prior?.title ?? bot.label,
      serverName: node.displayName,
      modelLabel: prior?.modelLabel,
      cwd: session.cwd ?? prior?.cwd,
      summaryText: prior?.summaryText,
      lastMessageText: prior?.lastMessageText,
      lastMessageAt: prior?.lastMessageAt,
      updatedAt: prior?.updatedAt ?? nowMs
    )
    recordRecentOptimistically(record)
    openDestination = SessionDestination(node: node, session: session, title: bot.displayName)
  }

  private func displayTitle(for record: RecentBotRecord) -> String {
    if let joined = joinedBots[record.id] {
      return joined.displayName
    }
    if let live = sessions[record.serverId]?.first(where: { $0.sessionId == record.sessionId }),
       let liveTitle = live.title?.trimmingCharacters(in: .whitespacesAndNewlines),
       !liveTitle.isEmpty {
      return liveTitle
    }
    return record.label
  }

  private func recentSubtitle(for record: RecentBotRecord, node: HubNode?) -> String {
    let server = node?.displayName ?? record.serverName ?? record.serverId
    let preview = [record.lastMessageText, record.summaryText]
      .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
      .first { !$0.isEmpty }
    if let preview {
      return "\(server) · \(preview)"
    }
    return server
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
        Button {
          openSession(node: node, session: session)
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

  private func openSession(node: HubNode, session: NodeSession) {
    let key = "\(node.serverId)::\(session.sessionId)"
    let prior = recentBots.first(where: { $0.id == key })
    let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
    let record = RecentBotRecord(
      serverId: node.serverId,
      sessionId: session.sessionId,
      openedAt: nowMs,
      title: session.title ?? joinedBots[key]?.label ?? prior?.title,
      serverName: node.displayName,
      modelLabel: prior?.modelLabel,
      cwd: session.cwd ?? prior?.cwd,
      summaryText: prior?.summaryText,
      lastMessageText: prior?.lastMessageText,
      lastMessageAt: prior?.lastMessageAt,
      updatedAt: prior?.updatedAt ?? nowMs
    )
    recordRecentOptimistically(record)
    let title = joinedBots[key]?.displayName ?? session.label
    openDestination = SessionDestination(node: node, session: session, title: title)
  }

  private func openRecent(_ record: RecentBotRecord) {
    let node = nodes.first(where: { $0.id == record.serverId })
      ?? HubNode(serverId: record.serverId, displayName: record.serverName ?? record.serverId, status: "offline", dshCapabilities: nil)
    let session = sessions[record.serverId]?.first(where: { $0.sessionId == record.sessionId })
      ?? NodeSession(serverId: record.serverId, sessionId: record.sessionId, running: false,
                     title: record.title ?? joinedBots[record.id]?.label, origin: nil, parentSessionId: nil, cwd: record.cwd)
    let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
    let updated = RecentBotRecord(
      serverId: record.serverId,
      sessionId: record.sessionId,
      openedAt: nowMs,
      title: session.title ?? record.title,
      serverName: node.displayName,
      modelLabel: record.modelLabel,
      cwd: session.cwd ?? record.cwd,
      summaryText: record.summaryText,
      lastMessageText: record.lastMessageText,
      lastMessageAt: record.lastMessageAt,
      updatedAt: record.updatedAt ?? nowMs
    )
    recordRecentOptimistically(updated)
    openDestination = SessionDestination(node: node, session: session, title: displayTitle(for: record))
  }

  private func recordRecentOptimistically(_ record: RecentBotRecord) {
    recentMutationEpoch += 1
    let epoch = recentMutationEpoch
    recentBots = ([record] + recentBots.filter { $0.id != record.id })
      .sorted { $0.openedAt > $1.openedAt }
      .prefix(8)
      .map { $0 }
    Task { await syncSaveRecent(record, epoch: epoch) }
  }

  private func removeRecent(_ record: RecentBotRecord) {
    recentMutationEpoch += 1
    let epoch = recentMutationEpoch
    recentBots.removeAll { $0.id == record.id }
    Task {
      do {
        let items = try await api.removeRecentBot(serverId: record.serverId, sessionId: record.sessionId)
        if epoch == recentMutationEpoch { recentBots = items }
      } catch {
        if (error as? HubFailure)?.status == 401 { expire() }
      }
    }
  }

  private func clearRecent() {
    guard !recentBots.isEmpty else { return }
    recentMutationEpoch += 1
    let epoch = recentMutationEpoch
    recentBots = []
    Task {
      do {
        let items = try await api.clearRecentBots()
        if epoch == recentMutationEpoch { recentBots = items }
      } catch {
        if (error as? HubFailure)?.status == 401 { expire() }
      }
    }
  }

  private func syncSaveRecent(_ record: RecentBotRecord, epoch: Int) async {
    do {
      let items = try await api.saveRecentBot(record)
      if epoch == recentMutationEpoch { recentBots = items }
    } catch {
      if (error as? HubFailure)?.status == 401 { expire() }
    }
  }

  private func loadRecentBots() async {
    let startEpoch = recentMutationEpoch
    do {
      let items = try await api.recentBots()
      try Task.checkCancellation()
      if startEpoch == recentMutationEpoch { recentBots = items }
    } catch {
      if (error as? HubFailure)?.status == 401 { expire() }
    }
  }

  private func loadJoinedBots() async {
    do {
      let list = try await api.joinedBots()
      try Task.checkCancellation()
      joinedBotList = list
    } catch {
      if (error as? HubFailure)?.status == 401 { expire() }
    }
  }

  private func follow() async {
    await loadNodes()
    async let recentRefresh: Void = loadRecentBots()
    async let joinedRefresh: Void = loadJoinedBots()
    _ = await (recentRefresh, joinedRefresh)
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
