import SwiftUI

struct WorkspaceView: View {
  private enum WorkspaceTab: String, CaseIterable {
    case maisBot = "Mais Bot"
    case nodes = "节点"
  }

  private struct SessionDestination: Hashable {
    let node: HubNode
    let session: NodeSession
    let title: String
  }

  private struct GroupDestination: Hashable {
    let groupId: String
    let name: String
  }

  private struct Snapshot {
    let nodeByID: [String: HubNode]
    let joinedByID: [String: JoinedBotSession]
    let sessionByKey: [String: NodeSession]
    let visibleJoined: [JoinedBotSession]
    let visibleRecent: [RecentBotRecord]
    let onlineCount: Int
    let runningCount: Int
    let maisBotCount: Int
  }

  let client: HubClient
  let active: Bool
  var todoCount = 0
  var userInitial = "M"
  var onOpenProfile: () -> Void = {}
  var onOpenTodos: () -> Void = {}
  var onInChatChanged: (Bool) -> Void = { _ in }
  let expire: () -> Void

  @AppStorage("mais.workspace.groupsExpanded") private var groupsExpanded = true
  @AppStorage("mais.workspace.joinedExpanded") private var joinedExpanded = true
  @State private var selectedTab: WorkspaceTab = .maisBot
  @State private var botsLoaded = false
  @State private var nodes: [HubNode] = []
  @State private var expanded: Set<String> = []
  @State private var sessions: [String: [NodeSession]] = [:]
  @State private var recentBots: [RecentBotRecord] = []
  @State private var joinedBotList: [JoinedBotSession] = []
  @State private var joinedError: String?
  @State private var groups: [GroupListItem] = []
  @State private var groupsAvailable = true
  @State private var groupsLoaded = false
  @State private var groupsError: String?
  @State private var recentMutationEpoch = 0
  @State private var openDestination: SessionDestination?
  @State private var openGroup: GroupDestination?
  @State private var showCreateGroup = false
  @State private var renamingGroup: GroupListItem?
  @State private var renameDraft = ""
  @State private var loading: Set<String> = []
  @State private var errors: [String: String] = [:]
  @State private var pending: [String: Set<String>] = [:]
  @State private var notice: String?
  @State private var loaded = false
  @State private var refreshing = false
  @State private var retry = 0

  private var api: NodeClient { NodeClient(client: client) }
  private var groupApi: GroupChatClient { GroupChatClient(client: client) }
  private var isInChat: Bool { openDestination != nil || openGroup != nil }

  private var greetingText: String {
    let hour = Calendar.current.component(.hour, from: Date())
    if hour < 6 { return "夜深了" }
    if hour < 11 { return "早上好" }
    if hour < 14 { return "中午好" }
    if hour < 18 { return "下午好" }
    return "晚上好"
  }

  private func makeSnapshot() -> Snapshot {
    let nodeByID = Dictionary(nodes.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    let joinedByID = Dictionary(joinedBotList.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    var sessionByKey: [String: NodeSession] = [:]
    var runningCount = 0
    for (serverId, list) in sessions {
      for session in list {
        sessionByKey["\(serverId)::\(session.sessionId)"] = session
        if session.running { runningCount += 1 }
      }
    }
    let visibleJoined = joinedBotList.sorted { lhs, rhs in
      let lhsOnline = nodeByID[lhs.serverId]?.online ?? lhs.online
      let rhsOnline = nodeByID[rhs.serverId]?.online ?? rhs.online
      if lhsOnline != rhsOnline { return lhsOnline && !rhsOnline }
      if lhs.canSend != rhs.canSend { return lhs.canSend && !rhs.canSend }
      return lhs.displayName.localizedStandardCompare(rhs.displayName) == .orderedAscending
    }
    let visibleRecent = recentBots.filter { record in
      if loaded && !nodes.isEmpty && nodeByID[record.serverId] == nil { return false }
      if sessions[record.serverId] != nil,
         sessionByKey[record.id] == nil,
         joinedByID[record.id] == nil {
        return false
      }
      return true
    }
    let onlineCount = nodes.reduce(0) { $0 + ($1.online ? 1 : 0) }
    var uniqueIDs = Set<String>()
    uniqueIDs.reserveCapacity(visibleRecent.count + visibleJoined.count)
    for item in visibleRecent { uniqueIDs.insert(item.id) }
    for item in visibleJoined { uniqueIDs.insert(item.id) }
    return Snapshot(
      nodeByID: nodeByID,
      joinedByID: joinedByID,
      sessionByKey: sessionByKey,
      visibleJoined: visibleJoined,
      visibleRecent: visibleRecent,
      onlineCount: onlineCount,
      runningCount: runningCount,
      maisBotCount: uniqueIDs.count + (groupsAvailable ? groups.count : 0)
    )
  }

  var body: some View {
    let snapshot = makeSnapshot()
    ScrollView {
      VStack(alignment: .leading, spacing: 0) {
        Color.clear.frame(height: 54).accessibilityHidden(true)

        if let notice {
          HStack(spacing: 10) {
            Image(systemName: "wifi.exclamationmark")
              .foregroundStyle(MaisTheme.amber)
            Text(notice)
              .font(.system(size: 13))
              .foregroundStyle(MaisTheme.ink2)
            Spacer(minLength: 6)
            Button("重新连接") { retry += 1 }
              .buttonStyle(MaisButtonStyle(kind: .tintedPrimary, size: .small, pill: true))
          }
          .padding(12)
          .maisCard(radius: 14)
          .padding(.horizontal, 18)
          .padding(.bottom, 12)
        }

        switch selectedTab {
        case .maisBot:
          maisBotContent(snapshot: snapshot)
        case .nodes:
          nodesContent(snapshot: snapshot)
        }
      }
      .frame(maxWidth: 580)
      .padding(.bottom, 110)
      .frame(maxWidth: .infinity)
    }
    .background(MaisTheme.canvas)
    .overlay(alignment: .top) {
      topBar(snapshot: snapshot)
        .background(alignment: .top) {
          MaisTopBarFade(color: MaisTheme.canvas, height: 74)
        }
    }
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
        let key = "\(destination.node.serverId)::\(destination.session.sessionId)"
        ChatScreen(
          title: destination.title,
          client: client,
          target: .node(destination.node, destination.session),
          active: active,
          initialJoined: joinedBotList.contains { $0.id == key },
          onMembershipChanged: { _ in Task { await loadJoinedBots() } },
          onRemovedFromRecent: {
            handleRemovedFromRecent(serverId: destination.node.serverId, sessionId: destination.session.sessionId)
          },
          expire: expire
        )
      }
    }
    .navigationDestination(isPresented: Binding(
      get: { openGroup != nil },
      set: { presented in
        if !presented {
          openGroup = nil
          Task { await loadGroups() }
        }
      }
    )) {
      if let targetGroup = openGroup {
        GroupChatView(
          groupId: targetGroup.groupId,
          initialName: targetGroup.name,
          client: client,
          active: active,
          nodes: nodes,
          joinedBots: joinedBotList,
          onRefreshJoinedBots: { await loadJoinedBots() },
          onGroupChanged: { Task { await loadGroups() } },
          expire: expire
        )
      }
    }
    .sheet(isPresented: $showCreateGroup) {
      GroupCreateSheet(
        client: client,
        nodes: nodes,
        joinedBots: joinedBotList,
        onRefreshJoinedBots: { await loadJoinedBots() },
        onCreated: { created in
          Task { await loadGroups() }
          openGroup = GroupDestination(groupId: created.groupId, name: created.name)
        }
      )
    }
    .alert("修改群名", isPresented: Binding(
      get: { renamingGroup != nil },
      set: { if !$0 { renamingGroup = nil } }
    )) {
      TextField("输入群名（1–60 字符）", text: $renameDraft)
      Button("取消", role: .cancel) { renamingGroup = nil }
      Button("保存") {
        guard let target = renamingGroup else { return }
        renamingGroup = nil
        let next = renameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !next.isEmpty, next.count <= 60 else { return }
        Task { await renameGroup(target.groupId, to: next) }
      }
    }
    .onChange(of: isInChat) { inChat in
      onInChatChanged(inChat)
    }
    .refreshable {
      await refreshAll()
    }
    .task(id: active && !isInChat ? retry : nil) {
      if active && !isInChat { await follow() }
    }
  }

  private func topBar(snapshot: Snapshot) -> some View {
    HStack(spacing: 10) {
      Button(action: onOpenProfile) {
        Text(userInitial)
          .font(.system(size: 14, weight: .bold))
          .foregroundStyle(MaisTheme.lavender)
          .frame(width: 36, height: 36)
          .background(MaisTheme.accentSoft, in: Circle())
          .overlay {
            Circle().strokeBorder(MaisTheme.accentBorder, lineWidth: 0.5)
          }
          .contentShape(Circle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel("打开我的")

      Spacer(minLength: 4)

      MaisSegmentedControl(
        selection: $selectedTab,
        options: WorkspaceTab.allCases,
        title: { $0.rawValue },
        badge: { tab in
          switch tab {
          case .maisBot: snapshot.maisBotCount > 0 ? "\(snapshot.maisBotCount)" : nil
          case .nodes: !nodes.isEmpty ? "\(snapshot.onlineCount)/\(nodes.count)" : nil
          }
        }
      )

      Spacer(minLength: 4)

      Button {
        Task { await refreshAll() }
      } label: {
        MaisGlassCircle(size: 36) {
          if refreshing {
            ProgressView().controlSize(.small).tint(MaisTheme.lavender)
          } else {
            Image(systemName: "arrow.clockwise")
              .font(.system(size: 14, weight: .semibold))
              .foregroundStyle(MaisTheme.ink2)
          }
        }
      }
      .buttonStyle(.plain)
      .disabled(refreshing)
      .accessibilityLabel("刷新工作台")
    }
    .padding(.horizontal, 16)
    .frame(height: 50)
  }

  private func refreshAll() async {
    guard !refreshing else { return }
    refreshing = true
    defer { refreshing = false }
    await loadNodes()
    async let recentRefresh: Void = loadRecentBots()
    async let joinedRefresh: Void = loadJoinedBots()
    async let groupsRefresh: Void = loadGroups()
    _ = await (recentRefresh, joinedRefresh, groupsRefresh)
    botsLoaded = true
    for node in nodes where node.online && expanded.contains(node.id) {
      await load(node)
    }
  }

  // MARK: - Mais Bot Tab (Kettu Home)

  @ViewBuilder
  private func maisBotContent(snapshot: Snapshot) -> some View {
    greetingHeader(snapshot: snapshot)
      .padding(.horizontal, 18)
      .padding(.top, 10)
      .padding(.bottom, 18)

    if !snapshot.visibleRecent.isEmpty {
      recentShelf(snapshot: snapshot)
        .padding(.bottom, 24)
    }

    if groupsAvailable {
      groupsSection()
        .padding(.bottom, groupsExpanded ? 24 : 16)
    }

    if !botsLoaded && !loaded && snapshot.visibleRecent.isEmpty && snapshot.visibleJoined.isEmpty && groups.isEmpty && notice == nil {
      ProgressView()
        .tint(MaisTheme.lavender)
        .frame(maxWidth: .infinity)
        .padding(.vertical, 48)
    } else {
      joinedSection(snapshot: snapshot)
    }
  }

  private func greetingHeader(snapshot: Snapshot) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      Text(greetingText)
        .font(.system(size: 28, weight: .bold))
        .tracking(-0.5)
        .foregroundStyle(MaisTheme.ink)
        .accessibilityAddTraits(.isHeader)

      HStack(spacing: 12) {
        if todoCount > 0 {
          Button(action: onOpenTodos) {
            HStack(spacing: 5) {
              Circle()
                .fill(MaisTheme.lavender)
                .frame(width: 6, height: 6)
              Text("\(todoCount) 待确认")
                .font(.system(size: 13.5, weight: .medium).monospacedDigit())
                .foregroundStyle(MaisTheme.ink)
            }
          }
          .buttonStyle(.plain)
        }

        if snapshot.runningCount > 0 {
          HStack(spacing: 5) {
            MaisDotMatrix(
              size: 11,
              color: MaisTheme.cyan,
              active: active && !isInChat
            )
            Text("\(snapshot.runningCount) 运行中")
              .font(.system(size: 13.5, weight: .medium).monospacedDigit())
              .foregroundStyle(MaisTheme.cyan)
          }
        }

        if !nodes.isEmpty {
          HStack(spacing: 5) {
            Circle()
              .fill(snapshot.onlineCount > 0 ? MaisTheme.green : MaisTheme.ink3)
              .frame(width: 6, height: 6)
            Text("\(snapshot.onlineCount)/\(nodes.count) 节点在线")
              .font(.system(size: 13.5).monospacedDigit())
              .foregroundStyle(MaisTheme.ink2)
          }
        } else if todoCount == 0 && snapshot.runningCount == 0 {
          Text("已连接 Mais Hub")
            .font(.system(size: 13.5))
            .foregroundStyle(MaisTheme.ink3)
        }
      }
      .lineLimit(1)
    }
  }

  private func recentShelf(snapshot: Snapshot) -> some View {
    let items = snapshot.visibleRecent
    return VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 6) {
        Text("最近")
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(MaisTheme.ink2)
        Text("\(items.count)")
          .font(.system(size: 12.5, weight: .medium).monospacedDigit())
          .foregroundStyle(MaisTheme.ink3)
        Spacer()
        Button("清空") {
          clearRecent()
        }
        .font(.system(size: 13))
        .foregroundStyle(MaisTheme.ink3)
        .buttonStyle(.plain)
        .accessibilityLabel("清空最近列表")
      }
      .padding(.horizontal, 18)

      ScrollView(.horizontal, showsIndicators: false) {
        HStack(alignment: .top, spacing: 12) {
          ForEach(items) { record in
            recentTile(record, snapshot: snapshot)
          }
        }
        .padding(.horizontal, 18)
      }
    }
  }

  private func recentTile(_ record: RecentBotRecord, snapshot: Snapshot) -> some View {
    let node = snapshot.nodeByID[record.serverId]
    let liveSession = snapshot.sessionByKey[record.id]
    let title = displayTitle(for: record, snapshot: snapshot)
    let serverName = node?.displayName ?? record.serverName ?? record.serverId
    let isOnline = node?.online ?? snapshot.joinedByID[record.id]?.online ?? false
    let isPending = pending[record.serverId]?.contains(record.sessionId) == true
    let isRunning = liveSession?.running == true
    let style = MaisBotTilePalette.style(for: record.id)
    let badgeColor: Color = isPending
      ? MaisTheme.lavender
      : (isRunning ? MaisTheme.cyan : (isOnline ? MaisTheme.green : MaisTheme.ink3))
    let shape = RoundedRectangle(cornerRadius: 15, style: .continuous)

    return Button {
      openRecent(record, snapshot: snapshot)
    } label: {
      VStack(spacing: 6) {
        ZStack {
          shape.fill(
            LinearGradient(
              colors: [style.top, style.bottom],
              startPoint: .topLeading,
              endPoint: .bottomTrailing
            )
          )
          .overlay {
            shape.strokeBorder(Color.white.opacity(0.10), lineWidth: 0.5)
          }
          Image(systemName: style.symbol)
            .font(.system(size: 22, weight: .medium))
            .foregroundStyle(style.iconColor)
            .opacity(isOnline ? 1 : 0.6)
        }
        .frame(width: 54, height: 54)
        .overlay(alignment: .topTrailing) {
          Circle()
            .fill(badgeColor)
            .frame(width: 11, height: 11)
            .overlay {
              Circle().strokeBorder(MaisTheme.canvas, lineWidth: 2)
            }
            .offset(x: 2, y: -2)
        }

        VStack(spacing: 1.5) {
          Text(title)
            .font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(MaisTheme.ink)
            .lineLimit(1)
          Text(serverName)
            .font(.system(size: 10.5))
            .foregroundStyle(MaisTheme.ink3)
            .lineLimit(1)
        }
        .frame(width: 68)
      }
      .frame(width: 68)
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

  private func sectionCollapseButton(isExpanded: Binding<Bool>, sectionName: String) -> some View {
    Button {
      withAnimation(.easeInOut(duration: 0.2)) {
        isExpanded.wrappedValue.toggle()
      }
    } label: {
      HStack(spacing: 3) {
        Text(isExpanded.wrappedValue ? "收起" : "展开")
          .font(.system(size: 12.5, weight: .medium))
        Image(systemName: isExpanded.wrappedValue ? "chevron.up" : "chevron.down")
          .font(.system(size: 10.5, weight: .semibold))
      }
      .foregroundStyle(MaisTheme.ink3)
      .padding(.horizontal, 6)
      .frame(height: 26)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel(isExpanded.wrappedValue ? "收起\(sectionName)" : "展开\(sectionName)")
  }

  private func groupsSection() -> some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 6) {
        Text("群聊")
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(MaisTheme.ink2)
        Text("\(groups.count)")
          .font(.system(size: 12.5, weight: .medium).monospacedDigit())
          .foregroundStyle(MaisTheme.ink3)
        Spacer()
        HStack(spacing: 8) {
          Button {
            showCreateGroup = true
          } label: {
            HStack(spacing: 4) {
              Image(systemName: "plus")
                .font(.system(size: 11, weight: .bold))
              Text("新建")
                .font(.system(size: 12, weight: .semibold))
            }
            .foregroundStyle(MaisTheme.lavender)
            .padding(.horizontal, 10)
            .frame(height: 26)
            .background(MaisTheme.accentSoft, in: Capsule())
            .overlay {
              Capsule().strokeBorder(MaisTheme.accentBorder, lineWidth: 0.5)
            }
          }
          .buttonStyle(.plain)
          .accessibilityLabel("新建群聊")

          sectionCollapseButton(isExpanded: $groupsExpanded, sectionName: "群聊")
        }
      }
      .padding(.horizontal, 18)

      if groupsExpanded {
        if !groups.isEmpty {
          VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(groups.enumerated()), id: \.element.id) { index, group in
              if index > 0 {
                MaisHairline().padding(.leading, 68)
              }
              groupRow(group)
            }
          }
        } else if let groupsError {
          HStack(spacing: 10) {
            Image(systemName: "exclamationmark.triangle")
              .foregroundStyle(MaisTheme.amber)
            Text("群聊加载失败：\(groupsError)")
              .font(.system(size: 13))
              .foregroundStyle(MaisTheme.ink2)
            Spacer(minLength: 6)
            Button("重试") { Task { await loadGroups() } }
              .buttonStyle(MaisButtonStyle(kind: .tintedPrimary, size: .small, pill: true))
          }
          .padding(12)
          .maisCard(radius: 14)
          .padding(.horizontal, 18)
          .padding(.top, 4)
        } else if !groupsLoaded {
          HStack(spacing: 10) {
            ProgressView().controlSize(.small).tint(MaisTheme.lavender)
            Text("正在加载…")
              .font(.system(size: 13.5))
              .foregroundStyle(MaisTheme.ink3)
          }
          .padding(.horizontal, 18)
          .padding(.vertical, 12)
        } else {
          HStack(spacing: 12) {
            MaisIconTile(
              size: 38,
              radius: 11,
              symbol: "person.3.fill",
              tint: MaisTheme.lavender,
              fill: MaisTheme.accentTint
            )
            VStack(alignment: .leading, spacing: 2) {
              Text("暂无群聊")
                .font(.system(size: 14.5, weight: .semibold))
                .foregroundStyle(MaisTheme.ink)
              Text("邀请多位 Bot 协同分工、讨论与总结")
                .font(.system(size: 12.5))
                .foregroundStyle(MaisTheme.ink3)
            }
            Spacer(minLength: 6)
            Button("新建群聊") {
              showCreateGroup = true
            }
            .buttonStyle(MaisButtonStyle(kind: .tintedPrimary, size: .small, pill: true))
          }
          .padding(12)
          .maisCard(radius: 16)
          .padding(.horizontal, 18)
          .padding(.top, 4)
        }
      }
    }
  }

  private func groupRow(_ group: GroupListItem) -> some View {
    let activeRound = group.activeRound
    let isRoundActive = activeRound.map { GroupChatLabels.isActiveRound($0.status) } ?? false
    return Button {
      openGroup = GroupDestination(groupId: group.groupId, name: group.name)
    } label: {
      HStack(spacing: 12) {
        MaisIconTile(
          size: 38,
          radius: 11,
          symbol: "person.3.fill",
          tint: MaisTheme.lavender,
          fill: MaisTheme.accentTint,
          statusColor: isRoundActive ? MaisTheme.cyan : nil
        )

        VStack(alignment: .leading, spacing: 2.5) {
          HStack(spacing: 5) {
            Text(group.name)
              .font(.system(size: 16, weight: .semibold))
              .foregroundStyle(MaisTheme.ink)
              .lineLimit(1)
            if group.pinned {
              Image(systemName: "pin.fill")
                .font(.system(size: 10.5))
                .foregroundStyle(MaisTheme.lavender)
            }
          }

          HStack(spacing: 4) {
            if let round = activeRound, isRoundActive {
              Text(GroupChatLabels.roundStatus(round.status))
                .fontWeight(.medium)
                .foregroundStyle(MaisTheme.cyan)
              if round.total > 0 {
                Text("·").foregroundStyle(MaisTheme.ink3)
                Text("已回复 \(round.replied)/\(round.total)")
                  .foregroundStyle(MaisTheme.cyan)
                  .monospacedDigit()
              }
            } else {
              Text("\(group.activeMemberCount) 位成员")
                .foregroundStyle(MaisTheme.ink2)
              Text("·").foregroundStyle(MaisTheme.ink3)
              Text(MaisRelativeTime.string(fromMs: group.lastActivityAt))
                .foregroundStyle(MaisTheme.ink3)
            }
          }
          .font(.system(size: 13))
          .lineLimit(1)
        }

        Spacer(minLength: 6)

        if isRoundActive {
          MaisDotMatrix(size: 13, color: MaisTheme.cyan, active: active && !isInChat)
        } else {
          Image(systemName: "chevron.right")
            .font(.system(size: 11.5, weight: .semibold))
            .foregroundStyle(MaisTheme.ink3)
        }
      }
      .padding(.horizontal, 18)
      .padding(.vertical, 12)
      .contentShape(Rectangle())
    }
    .buttonStyle(WorkspaceRowPressStyle())
    .contextMenu {
      Button {
        Task { await toggleGroupPin(group) }
      } label: {
        Label(group.pinned ? "取消置顶" : "置顶群聊", systemImage: group.pinned ? "pin.slash" : "pin")
      }
      Button {
        renameDraft = group.name
        renamingGroup = group
      } label: {
        Label("修改群名", systemImage: "pencil")
      }
    }
  }

  private func joinedSection(snapshot: Snapshot) -> some View {
    let items = snapshot.visibleJoined
    return VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 6) {
        Text("已加入 Mais Bot")
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(MaisTheme.ink2)
        Text("\(items.count)")
          .font(.system(size: 12.5, weight: .medium).monospacedDigit())
          .foregroundStyle(MaisTheme.ink3)
        Spacer()
        sectionCollapseButton(isExpanded: $joinedExpanded, sectionName: "已加入 Mais Bot")
      }
      .padding(.horizontal, 18)

      if joinedExpanded {
        if !items.isEmpty {
          VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(items.enumerated()), id: \.element.id) { index, bot in
              if index > 0 {
                MaisHairline().padding(.leading, 68)
              }
              joinedRow(bot, snapshot: snapshot)
            }
          }
        } else if let joinedError {
          HStack(spacing: 10) {
            Image(systemName: "exclamationmark.triangle")
              .foregroundStyle(MaisTheme.amber)
            Text("已加入的会话加载失败：\(joinedError)")
              .font(.system(size: 13))
              .foregroundStyle(MaisTheme.ink2)
            Spacer(minLength: 6)
            Button("重试") { Task { await loadJoinedBots() } }
              .buttonStyle(MaisButtonStyle(kind: .tintedPrimary, size: .small, pill: true))
          }
          .padding(12)
          .maisCard(radius: 14)
          .padding(.horizontal, 18)
          .padding(.top, 4)
        } else if !botsLoaded {
          HStack(spacing: 10) {
            ProgressView().controlSize(.small).tint(MaisTheme.lavender)
            Text("正在加载…")
              .font(.system(size: 13.5))
              .foregroundStyle(MaisTheme.ink3)
          }
          .padding(.horizontal, 18)
          .padding(.vertical, 16)
        } else {
          VStack(spacing: 10) {
            MaisIconTile(
              size: 40,
              radius: 12,
              symbol: "sparkles",
              tint: MaisTheme.lavender,
              fill: MaisTheme.accentTint
            )
            Text("暂无已加入的会话")
              .font(.system(size: 15, weight: .semibold))
              .foregroundStyle(MaisTheme.ink)
            Text("前往「节点」进入对话，在右上角菜单中选择「加入到 Mais Bot」")
              .font(.system(size: 13))
              .foregroundStyle(MaisTheme.ink3)
              .multilineTextAlignment(.center)
            Button("前往节点") {
              selectedTab = .nodes
            }
            .buttonStyle(MaisButtonStyle(kind: .tintedPrimary, size: .small, pill: true))
            .padding(.top, 2)
          }
          .frame(maxWidth: .infinity)
          .padding(.horizontal, 18)
          .padding(.vertical, 24)
          .maisCard(radius: 16)
          .padding(.horizontal, 18)
          .padding(.top, 4)
        }
      }
    }
  }

  private func joinedRow(_ bot: JoinedBotSession, snapshot: Snapshot) -> some View {
    let node = snapshot.nodeByID[bot.serverId]
    let liveSession = snapshot.sessionByKey[bot.id]
    let isOnline = node?.online ?? bot.online
    let isPending = pending[bot.serverId]?.contains(bot.sessionId) == true
    let isRunning = liveSession?.running == true
    let serverName = node?.displayName ?? bot.serverId
    let style = MaisBotTilePalette.style(for: bot.id)
    let statusDot: Color = isPending
      ? MaisTheme.lavender
      : (isRunning ? MaisTheme.cyan : (isOnline ? MaisTheme.green : MaisTheme.ink3))

    return Button {
      openJoined(bot, snapshot: snapshot)
    } label: {
      HStack(spacing: 12) {
        MaisIconTile(
          size: 38,
          radius: 11,
          symbol: style.symbol,
          tint: style.iconColor,
          fill: style.bottom.opacity(0.9),
          statusColor: statusDot
        )

        VStack(alignment: .leading, spacing: 2.5) {
          Text(bot.displayName)
            .font(.system(size: 16, weight: .semibold))
            .foregroundStyle(isOnline ? MaisTheme.ink : MaisTheme.ink2)
            .lineLimit(1)

          HStack(spacing: 4) {
            if isPending {
              Text("待处理")
                .fontWeight(.medium)
                .foregroundStyle(MaisTheme.lavender)
              Text("·").foregroundStyle(MaisTheme.ink3)
            } else if isRunning {
              Text("运行中")
                .fontWeight(.medium)
                .foregroundStyle(MaisTheme.cyan)
              Text("·").foregroundStyle(MaisTheme.ink3)
            }
            Text(serverName)
              .foregroundStyle(MaisTheme.ink2)
            if !isOnline {
              Text("· 已离线").foregroundStyle(MaisTheme.ink3)
            } else if !bot.canSend {
              Text("· 只读").foregroundStyle(MaisTheme.ink3)
            }
          }
          .font(.system(size: 13))
          .lineLimit(1)
        }

        Spacer(minLength: 6)

        if isRunning {
          MaisDotMatrix(size: 13, color: MaisTheme.cyan, active: active && !isInChat)
        } else if isPending {
          Circle().fill(MaisTheme.lavender).frame(width: 8, height: 8)
        } else if !isOnline {
          Text("离线")
            .font(.system(size: 12))
            .foregroundStyle(MaisTheme.ink3)
        } else if !bot.canSend {
          Text("只读")
            .font(.system(size: 12))
            .foregroundStyle(MaisTheme.ink3)
        } else {
          Image(systemName: "chevron.right")
            .font(.system(size: 11.5, weight: .semibold))
            .foregroundStyle(MaisTheme.ink3)
        }
      }
      .padding(.horizontal, 18)
      .padding(.vertical, 12)
      .contentShape(Rectangle())
    }
    .buttonStyle(WorkspaceRowPressStyle())
  }

  // MARK: - Nodes Tab (Kettu Collapsible Host Groups)

  @ViewBuilder
  private func nodesContent(snapshot: Snapshot) -> some View {
    HStack(alignment: .center) {
      Text("节点")
        .font(.system(size: 28, weight: .bold))
        .tracking(-0.5)
        .foregroundStyle(MaisTheme.ink)
        .accessibilityAddTraits(.isHeader)
      Spacer()
      if !nodes.isEmpty {
        MaisPill(
          title: "\(snapshot.onlineCount) / \(nodes.count) 在线",
          color: snapshot.onlineCount > 0 ? MaisTheme.green : MaisTheme.ink3,
          tint: snapshot.onlineCount > 0 ? MaisTheme.greenTint : MaisTheme.subtle
        )
      }
    }
    .padding(.horizontal, 18)
    .padding(.top, 10)
    .padding(.bottom, 14)

    if nodes.isEmpty && notice == nil {
      Group {
        if loaded {
          VStack(spacing: 10) {
            MaisIconTile(size: 48, radius: 14, symbol: "server.rack", tint: MaisTheme.ink3, fill: MaisTheme.subtle)
            Text("没有已连接的节点")
              .font(.system(size: 15, weight: .medium))
              .foregroundStyle(MaisTheme.ink2)
          }
        } else {
          ProgressView().tint(MaisTheme.lavender)
        }
      }
      .frame(maxWidth: .infinity)
      .padding(.vertical, 56)
    }

    ForEach(Array(nodes.enumerated()), id: \.element.id) { index, node in
      if index > 0 {
        MaisHairline().padding(.horizontal, 18)
          .padding(.vertical, 6)
      }
      nodeGroup(node, snapshot: snapshot)
    }
  }

  private func nodeGroup(_ node: HubNode, snapshot: Snapshot) -> some View {
    let isExpanded = expanded.contains(node.id)
    let connecting = node.status == "connecting"
    let sessionCount = sessions[node.id]?.count
    let statusColor: Color = node.online ? MaisTheme.green : (connecting ? MaisTheme.cyan : MaisTheme.ink3)
    let statusTitle = node.online ? "在线" : (connecting ? "连接中" : "离线")

    return VStack(alignment: .leading, spacing: 0) {
      Button {
        if isExpanded { expanded.remove(node.id) }
        else { expanded.insert(node.id) }
      } label: {
        HStack(spacing: 8) {
          Image(systemName: "desktopcomputer")
            .font(.system(size: 13, weight: .medium))
            .foregroundStyle(node.online ? MaisTheme.lavender : MaisTheme.ink3)
            .accessibilityHidden(true)

          Text(node.displayName)
            .font(.system(size: 15, weight: .semibold))
            .foregroundStyle(node.online ? MaisTheme.ink : MaisTheme.ink2)
            .lineLimit(1)

          if let sessionCount {
            Text("\(sessionCount)")
              .font(.system(size: 12.5, weight: .medium).monospacedDigit())
              .foregroundStyle(MaisTheme.ink3)
          }

          Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
            .font(.system(size: 10.5, weight: .semibold))
            .foregroundStyle(MaisTheme.ink3)

          Spacer(minLength: 8)

          HStack(spacing: 5) {
            Circle().fill(statusColor).frame(width: 6, height: 6)
            Text(statusTitle)
              .font(.system(size: 12, weight: .medium))
              .foregroundStyle(statusColor)
          }
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 12)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityHint(isExpanded ? "折叠会话" : "展开会话")

      if isExpanded {
        sessionRows(node, snapshot: snapshot)
          .task(id: node.online) {
            if node.online && sessions[node.id] == nil { await load(node) }
          }
      }
    }
  }

  @ViewBuilder
  private func sessionRows(_ node: HubNode, snapshot: Snapshot) -> some View {
    if !node.online {
      Text("节点离线")
        .font(.system(size: 13.5))
        .foregroundStyle(MaisTheme.ink3)
        .padding(.horizontal, 18)
        .padding(.vertical, 10)
    } else if let error = errors[node.id] {
      HStack(spacing: 10) {
        Text(error)
          .font(.system(size: 13))
          .foregroundStyle(MaisTheme.ink2)
        Spacer()
        Button("重试") { Task { await load(node) } }
          .buttonStyle(MaisButtonStyle(kind: .tintedPrimary, size: .small, pill: true))
      }
      .padding(.horizontal, 18)
      .padding(.vertical, 10)
    } else if let items = sessions[node.id] {
      if items.isEmpty {
        Text("暂无会话")
          .font(.system(size: 13.5))
          .foregroundStyle(MaisTheme.ink3)
          .padding(.horizontal, 18)
          .padding(.vertical, 10)
      } else {
        ForEach(Array(items.enumerated()), id: \.element.id) { index, session in
          if index > 0 {
            MaisHairline().padding(.leading, 56)
          }
          let isPending = pending[node.id]?.contains(session.sessionId) == true
          let folder = shortenedCwd(session.cwd)
          Button {
            openSession(node: node, session: session, snapshot: snapshot)
          } label: {
            HStack(spacing: 11) {
              MaisIconTile(
                size: 30,
                radius: 8,
                symbol: "text.bubble",
                tint: isPending ? MaisTheme.lavender : (session.running ? MaisTheme.cyan : MaisTheme.ink2),
                fill: isPending ? MaisTheme.accentTint : (session.running ? MaisTheme.cyanTint : MaisTheme.subtle)
              )

              VStack(alignment: .leading, spacing: 2) {
                Text(session.label)
                  .font(.system(size: 15, weight: .medium))
                  .foregroundStyle(MaisTheme.ink)
                  .lineLimit(1)
                if let folder {
                  Text(folder)
                    .font(.system(size: 12.5))
                    .foregroundStyle(MaisTheme.ink3)
                    .lineLimit(1)
                }
              }

              Spacer(minLength: 6)

              if isPending {
                Circle().fill(MaisTheme.lavender).frame(width: 8, height: 8)
              } else if session.running {
                MaisDotMatrix(size: 12, color: MaisTheme.cyan, active: active && !isInChat)
              } else {
                Image(systemName: "chevron.right")
                  .font(.system(size: 11, weight: .semibold))
                  .foregroundStyle(MaisTheme.ink3)
              }
            }
            .padding(.horizontal, 18)
            .padding(.vertical, 10)
            .contentShape(Rectangle())
          }
          .buttonStyle(WorkspaceRowPressStyle())
        }
      }
    } else {
      ProgressView()
        .tint(MaisTheme.lavender)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 18)
        .padding(.vertical, 12)
    }
  }

  private func shortenedCwd(_ cwd: String?) -> String? {
    guard let trimmed = cwd?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
      return nil
    }
    let last = URL(fileURLWithPath: trimmed).lastPathComponent
    return last.isEmpty || last == "/" ? trimmed : last
  }

  // MARK: - Actions & Networking (preserved)

  private func openJoined(_ bot: JoinedBotSession, snapshot: Snapshot) {
    let node = snapshot.nodeByID[bot.serverId]
      ?? HubNode(serverId: bot.serverId, displayName: bot.serverId, status: "offline", dshCapabilities: nil)
    let prior = recentBots.first(where: { $0.id == bot.id })
    let session = snapshot.sessionByKey[bot.id]
      ?? NodeSession(serverId: bot.serverId, sessionId: bot.sessionId, running: false,
                     title: bot.label, origin: nil, parentSessionId: nil, cwd: prior?.cwd)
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

  private func displayTitle(for record: RecentBotRecord, snapshot: Snapshot) -> String {
    if let joined = snapshot.joinedByID[record.id] {
      return joined.displayName
    }
    if let live = snapshot.sessionByKey[record.id],
       let liveTitle = live.title?.trimmingCharacters(in: .whitespacesAndNewlines),
       !liveTitle.isEmpty {
      return liveTitle
    }
    return record.label
  }

  private func openSession(node: HubNode, session: NodeSession, snapshot: Snapshot) {
    let key = "\(node.serverId)::\(session.sessionId)"
    let prior = recentBots.first(where: { $0.id == key })
    let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
    let record = RecentBotRecord(
      serverId: node.serverId,
      sessionId: session.sessionId,
      openedAt: nowMs,
      title: session.title ?? snapshot.joinedByID[key]?.label ?? prior?.title,
      serverName: node.displayName,
      modelLabel: prior?.modelLabel,
      cwd: session.cwd ?? prior?.cwd,
      summaryText: prior?.summaryText,
      lastMessageText: prior?.lastMessageText,
      lastMessageAt: prior?.lastMessageAt,
      updatedAt: prior?.updatedAt ?? nowMs
    )
    recordRecentOptimistically(record)
    let title = snapshot.joinedByID[key]?.displayName ?? session.label
    openDestination = SessionDestination(node: node, session: session, title: title)
  }

  private func openRecent(_ record: RecentBotRecord, snapshot: Snapshot) {
    let node = snapshot.nodeByID[record.serverId]
      ?? HubNode(serverId: record.serverId, displayName: record.serverName ?? record.serverId, status: "offline", dshCapabilities: nil)
    let session = snapshot.sessionByKey[record.id]
      ?? NodeSession(serverId: record.serverId, sessionId: record.sessionId, running: false,
                     title: record.title ?? snapshot.joinedByID[record.id]?.label, origin: nil, parentSessionId: nil, cwd: record.cwd)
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
    openDestination = SessionDestination(node: node, session: session, title: displayTitle(for: record, snapshot: snapshot))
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

  private func handleRemovedFromRecent(serverId: String, sessionId: String) {
    let key = "\(serverId)::\(sessionId)"
    recentMutationEpoch += 1
    recentBots.removeAll { $0.id == key }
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
      joinedError = nil
    } catch {
      guard !Task.isCancelled else { return }
      if (error as? HubFailure)?.status == 401 { expire() }
      else { joinedError = error.localizedDescription }
    }
  }

  private func loadGroups() async {
    do {
      let result = try await groupApi.listGroups()
      try Task.checkCancellation()
      groupsAvailable = result.available
      groups = result.groups
      groupsLoaded = true
      groupsError = nil
    } catch {
      guard !Task.isCancelled else { return }
      if (error as? HubFailure)?.status == 401 { expire() }
      else {
        groupsLoaded = true
        groupsError = error.localizedDescription
      }
    }
  }

  private func toggleGroupPin(_ group: GroupListItem) async {
    do {
      let updated = try await groupApi.patchGroup(groupId: group.groupId, pinned: !group.pinned)
      if let index = groups.firstIndex(where: { $0.groupId == group.groupId }) {
        let existing = groups[index]
        groups[index] = GroupListItem(from: updated.group, members: updated.members, activeRound: existing.activeRound)
        groups = GroupChatClient.sortGroups(groups)
      }
    } catch {
      if (error as? HubFailure)?.status == 401 { expire() }
      else { groupsError = error.localizedDescription }
    }
  }

  private func renameGroup(_ groupId: String, to name: String) async {
    do {
      let updated = try await groupApi.patchGroup(groupId: groupId, name: name)
      if let index = groups.firstIndex(where: { $0.groupId == groupId }) {
        let existing = groups[index]
        groups[index] = GroupListItem(from: updated.group, members: updated.members, activeRound: existing.activeRound)
        groups = GroupChatClient.sortGroups(groups)
      }
    } catch {
      if (error as? HubFailure)?.status == 401 { expire() }
      else { groupsError = error.localizedDescription }
    }
  }

  private func follow() async {
    var backoffSeconds = 1
    while !Task.isCancelled {
      async let nodesRefresh: Void = loadNodes()
      async let recentRefresh: Void = loadRecentBots()
      async let joinedRefresh: Void = loadJoinedBots()
      async let groupsRefresh: Void = loadGroups()
      _ = await (nodesRefresh, recentRefresh, joinedRefresh, groupsRefresh)
      botsLoaded = true
      guard !Task.isCancelled, notice == nil else { return }
      do {
        let socket = try client.socket()
        socket.resume()
        defer { socket.cancel(with: .goingAway, reason: nil) }
        backoffSeconds = 1
        try await withTaskCancellationHandler {
          while !Task.isCancelled {
            let message = try await socket.receive()
            try Task.checkCancellation()
            guard let frame = try await Task.detached(priority: .userInitiated, operation: {
              try HubDownlink.parse(message)
            }).value else { continue }
            await apply(frame)
          }
        } onCancel: {
          socket.cancel(with: .goingAway, reason: nil)
        }
      } catch {
        guard !Task.isCancelled else { return }
        if error is URLError {
          let delay = backoffSeconds
          backoffSeconds = min(backoffSeconds * 2, 15)
          try? await Task.sleep(for: .seconds(delay))
          continue
        }
        await loadNodes()
        if notice == nil { report(error) }
        return
      }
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

private struct WorkspaceRowPressStyle: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .background(configuration.isPressed ? Color.white.opacity(0.04) : Color.clear)
      .animation(.easeOut(duration: 0.08), value: configuration.isPressed)
  }
}
