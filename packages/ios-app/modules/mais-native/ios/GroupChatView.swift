import SwiftUI
import UIKit

struct GroupChatView: View {
  private struct RawSessionDestination: Hashable {
    let node: HubNode
    let session: NodeSession
    let title: String
  }

  let groupId: String
  let initialName: String
  let client: HubClient
  let active: Bool
  let nodes: [HubNode]
  let joinedBots: [JoinedBotSession]
  let onRefreshJoinedBots: () async -> Void
  let onGroupChanged: () -> Void
  let expire: () -> Void

  @StateObject private var store: GroupChatStore
  @Environment(\.dismiss) private var dismiss

  @State private var draftText = ""
  @State private var scopeKind: GroupScopeKind = .auto
  @State private var chipMemberIds: [String] = []
  @State private var quoteIds: [String] = []
  @State private var appendMode = false

  @State private var stickToBottom = true
  @State private var highlightMessageId: String?
  @State private var highlightTask: Task<Void, Never>?
  @State private var copiedMessageId: String?

  @State private var showScopePicker = false
  @State private var showProgressSheet = false
  @State private var showMembersSheet = false
  @State private var showRenameAlert = false
  @State private var renameDraft = ""
  @State private var renameBusy = false
  @State private var openRawSession: RawSessionDestination?

  private static let timeFormatter: DateFormatter = {
    let formatter = DateFormatter()
    formatter.dateFormat = "HH:mm"
    return formatter
  }()

  init(
    groupId: String,
    initialName: String,
    client: HubClient,
    active: Bool,
    nodes: [HubNode],
    joinedBots: [JoinedBotSession],
    onRefreshJoinedBots: @escaping () async -> Void,
    onGroupChanged: @escaping () -> Void,
    expire: @escaping () -> Void
  ) {
    self.groupId = groupId
    self.initialName = initialName
    self.client = client
    self.active = active
    self.nodes = nodes
    self.joinedBots = joinedBots
    self.onRefreshJoinedBots = onRefreshJoinedBots
    self.onGroupChanged = onGroupChanged
    self.expire = expire
    _store = StateObject(
      wrappedValue: GroupChatStore(
        groupId: groupId,
        client: client,
        onGroupChanged: onGroupChanged,
        expire: expire
      )
    )
  }

  private var displayName: String {
    store.group?.name ?? initialName
  }

  private var nodeNamesByID: [String: String] {
    Dictionary(nodes.map { ($0.serverId, $0.displayName) }, uniquingKeysWith: { first, _ in first })
  }

  private var activeProgressText: String {
    guard let progress = store.headerProgress else {
      return "\(store.activeMembers.count) 人"
    }
    if progress.total == 0 {
      if !store.activeMembers.isEmpty { return "\(store.activeMembers.count) 人" }
      return progress.round.status == "queued" ? "排队中" : GroupChatLabels.roundStatus(progress.round.status)
    }
    return "已回复 \(progress.replied)/\(progress.total)"
  }

  private var effectiveScopeKind: GroupScopeKind {
    if scopeKind == .members && chipMemberIds.isEmpty { return .auto }
    return scopeKind
  }

  private var effectiveMemberIds: [String] {
    effectiveScopeKind == .members ? chipMemberIds : []
  }

  private var appendRejectedCanQueue: Bool {
    guard let error = store.error, appendMode else { return false }
    return error.range(of: "补充|collecting|下一议题|总结|变化", options: [.regularExpression, .caseInsensitive]) != nil
  }

  private var quotedItems: [GroupQuotePreview] {
    let byID = Dictionary(store.messages.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
    return quoteIds.map { id in
      if let message = byID[id] {
        return GroupQuotePreview(
          messageId: id,
          authorLabel: message.authorLabel,
          textPreview: String(message.text.prefix(48))
        )
      }
      return GroupQuotePreview(messageId: id, authorLabel: "消息", textPreview: id)
    }
  }

  private var duplicateMemberLabels: Set<String> {
    var counts: [String: Int] = [:]
    for member in store.activeMembers {
      counts[member.label, default: 0] += 1
    }
    return Set(counts.filter { $0.value > 1 }.keys)
  }

  var body: some View {
    ScrollViewReader { proxy in
      VStack(spacing: 0) {
        ZStack(alignment: .bottom) {
          ScrollView {
            LazyVStack(alignment: .leading, spacing: 14) {
              Color.clear.frame(height: 54).accessibilityHidden(true)

              if !store.queuedRounds.isEmpty {
                queuedStrip
              }

              if store.loadingGroup && store.messages.isEmpty {
                ProgressView()
                  .tint(MaisTheme.lavender)
                  .frame(maxWidth: .infinity)
                  .padding(.vertical, 64)
              } else {
                if store.hasMoreMessages {
                  Button {
                    Task { _ = await store.loadOlder() }
                  } label: {
                    HStack(spacing: 6) {
                      if store.loadingOlder {
                        ProgressView().controlSize(.small).tint(MaisTheme.lavender)
                      }
                      Text(store.loadingOlder ? "正在加载…" : "加载更早消息")
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(MaisTheme.ink2)
                    }
                    .padding(.horizontal, 14)
                    .frame(height: 30)
                    .background(MaisTheme.subtle, in: Capsule())
                    .overlay { Capsule().strokeBorder(MaisTheme.line, lineWidth: 0.5) }
                  }
                  .buttonStyle(.plain)
                  .disabled(store.loadingOlder)
                  .frame(maxWidth: .infinity)
                }

                if store.messages.isEmpty {
                  emptyState
                } else {
                  ForEach(store.messages) { message in
                    messageView(message, proxy: proxy)
                      .id(message.id)
                  }
                }
              }

              Color.clear
                .frame(height: 1)
                .id("group-bottom")
                .onAppear {
                  stickToBottom = true
                  store.markRead()
                }
                .onDisappear {
                  stickToBottom = false
                }
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 14)
            .frame(maxWidth: 680)
            .frame(maxWidth: .infinity)
          }
          .background(MaisTheme.canvas)
          .scrollDismissesKeyboard(.interactively)
          .overlay(alignment: .top) {
            topBar
              .background(alignment: .top) {
                MaisTopBarFade(color: MaisTheme.canvas, height: 74)
              }
          }

          if !stickToBottom && !store.messages.isEmpty {
            Button {
              stickToBottom = true
              store.markRead()
              withAnimation(.easeOut(duration: 0.22)) {
                proxy.scrollTo("group-bottom", anchor: .bottom)
              }
            } label: {
              HStack(spacing: 5) {
                Image(systemName: "chevron.down")
                  .font(.system(size: 11.5, weight: .semibold))
                  .foregroundStyle(MaisTheme.lavender)
                Text(store.unreadCount > 0 ? "未读 \(store.unreadCount) 条" : "回到底部")
                  .font(.system(size: 12.5, weight: .medium))
                  .foregroundStyle(MaisTheme.ink)
              }
              .padding(.horizontal, 12)
              .frame(height: 32)
              .background(MaisTheme.card.opacity(0.96), in: Capsule())
              .overlay { Capsule().strokeBorder(MaisTheme.lineStrong, lineWidth: 0.5) }
              .shadow(color: .black.opacity(0.30), radius: 10, y: 4)
            }
            .buttonStyle(.plain)
            .padding(.bottom, 10)
            .transition(.opacity)
          }
        }

        composerTray(proxy: proxy)
      }
      .onChange(of: store.messages.last?.id) { lastID in
        guard lastID != nil else { return }
        if stickToBottom {
          withAnimation(.easeOut(duration: 0.18)) {
            proxy.scrollTo("group-bottom", anchor: .bottom)
          }
        }
      }
      .onChange(of: store.loadingGroup) { loading in
        if !loading && !store.messages.isEmpty {
          DispatchQueue.main.async {
            proxy.scrollTo("group-bottom", anchor: .bottom)
          }
        }
      }
    }
    .background(MaisTheme.canvas)
    .toolbar(.hidden, for: .navigationBar)
    .background(PopGestureEnabler())
    .navigationDestination(isPresented: Binding(
      get: { openRawSession != nil },
      set: { if !$0 { openRawSession = nil } }
    )) {
      if let dest = openRawSession {
        ChatScreen(
          title: dest.title,
          client: client,
          target: .node(dest.node, dest.session),
          active: active,
          expire: expire
        )
      }
    }
    .sheet(isPresented: $showScopePicker) {
      scopePickerSheet
    }
    .sheet(isPresented: $showProgressSheet) {
      progressSheet
    }
    .sheet(isPresented: $showMembersSheet) {
      GroupMembersSheet(
        store: store,
        nodes: nodes,
        joinedBots: joinedBots,
        onRefreshJoinedBots: onRefreshJoinedBots,
        onOpenRawSession: { member in
          showMembersSheet = false
          openMemberRawSession(member)
        }
      )
    }
    .alert("修改群名", isPresented: $showRenameAlert) {
      TextField("输入群名（1–60 字符）", text: $renameDraft)
      Button("取消", role: .cancel) {}
      Button("保存") {
        let next = renameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !next.isEmpty, !renameBusy else { return }
        renameBusy = true
        Task {
          defer { renameBusy = false }
          try? await store.renameGroup(next)
        }
      }
    }
    .onChange(of: store.activeRound?.status) { status in
      if appendMode && status != "collecting" {
        appendMode = false
      }
    }
    .task(id: active && openRawSession == nil ? store.retryID : nil) {
      if active && openRawSession == nil {
        await store.follow()
      }
    }
    .onDisappear {
      highlightTask?.cancel()
    }
  }

  // MARK: - Top Bar

  private var topBar: some View {
    HStack(spacing: 10) {
      Button {
        dismiss()
      } label: {
        MaisGlassCircle(size: 36) {
          Image(systemName: "chevron.left")
            .font(.system(size: 15, weight: .semibold))
            .foregroundStyle(MaisTheme.ink)
            .offset(x: -1)
        }
      }
      .buttonStyle(.plain)
      .accessibilityLabel("返回工作台")

      VStack(alignment: .leading, spacing: 1.5) {
        HStack(spacing: 5) {
          Text(displayName)
            .font(.system(size: 16, weight: .semibold))
            .foregroundStyle(MaisTheme.ink)
            .lineLimit(1)
          if store.group?.pinned == true {
            Image(systemName: "pin.fill")
              .font(.system(size: 10.5))
              .foregroundStyle(MaisTheme.lavender)
          }
        }
        if let activeRound = store.activeRound {
          HStack(spacing: 5) {
            MaisDotMatrix(size: 10, color: MaisTheme.cyan, active: active && openRawSession == nil)
            Text(GroupChatLabels.roundStatus(activeRound.status))
              .font(.system(size: 11.5, weight: .medium))
              .foregroundStyle(MaisTheme.cyan)
              .lineLimit(1)
          }
        } else {
          Text("群成员 \(store.activeMembers.count) 人")
            .font(.system(size: 11.5))
            .foregroundStyle(MaisTheme.ink2)
            .lineLimit(1)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)

      Button {
        showProgressSheet = true
      } label: {
        Text(activeProgressText)
          .font(.system(size: 11.5, weight: .medium).monospacedDigit())
          .foregroundStyle(store.activeRound != nil ? MaisTheme.lavender : MaisTheme.ink2)
          .padding(.horizontal, 10)
          .frame(height: 30)
          .background(store.activeRound != nil ? MaisTheme.accentSoft : MaisTheme.chrome.opacity(0.84), in: Capsule())
          .overlay {
            Capsule()
              .strokeBorder(store.activeRound != nil ? MaisTheme.accentBorder : MaisTheme.lineStrong, lineWidth: 0.5)
          }
      }
      .buttonStyle(.plain)
      .accessibilityLabel("查看点名进度")

      Menu {
        Button {
          showMembersSheet = true
        } label: {
          Label("群成员（\(store.activeMembers.count)）", systemImage: "person.2")
        }

        Button {
          Task { await store.togglePin() }
        } label: {
          Label(store.group?.pinned == true ? "取消置顶" : "置顶群聊", systemImage: store.group?.pinned == true ? "pin.slash" : "pin")
        }

        Button {
          renameDraft = displayName
          showRenameAlert = true
        } label: {
          Label("修改群名", systemImage: "pencil")
        }

        Divider()

        Button {
          Task { await store.refreshSnapshot() }
        } label: {
          Label("刷新", systemImage: "arrow.clockwise")
        }
      } label: {
        MaisGlassCircle(size: 36) {
          Image(systemName: "line.3.horizontal")
            .font(.system(size: 15, weight: .semibold))
            .foregroundStyle(MaisTheme.ink)
        }
      }
      .accessibilityLabel("群聊菜单")
    }
    .padding(.horizontal, 14)
    .frame(height: 50)
  }

  // MARK: - Queued Strip

  private var queuedStrip: some View {
    VStack(spacing: 6) {
      ForEach(Array(store.queuedRounds.enumerated()), id: \.element.id) { index, round in
        HStack(spacing: 8) {
          Text("下一议题 #\(index + 1)")
            .font(.system(size: 10.5, weight: .semibold))
            .foregroundStyle(.white)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(MaisTheme.accent, in: RoundedRectangle(cornerRadius: 5, style: .continuous))

          Text(round.userText)
            .font(.system(size: 12.5))
            .foregroundStyle(MaisTheme.ink)
            .lineLimit(1)
            .frame(maxWidth: .infinity, alignment: .leading)

          Button("撤回") {
            Task { await store.roundAction(round.roundId, action: "withdraw") }
          }
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(MaisTheme.ink2)
          .padding(.horizontal, 8)
          .frame(height: 26)
          .background(MaisTheme.subtle, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
          .buttonStyle(.plain)
          .disabled(store.busyRoundIDs.contains(round.roundId))
        }
      }
    }
    .padding(10)
    .background(MaisTheme.accentTint, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    .overlay {
      RoundedRectangle(cornerRadius: 12, style: .continuous)
        .strokeBorder(MaisTheme.accentBorder, lineWidth: 0.5)
        .allowsHitTesting(false)
    }
  }

  private var emptyState: some View {
    VStack(spacing: 10) {
      MaisIconTile(
        size: 46,
        radius: 14,
        symbol: "person.3.fill",
        tint: MaisTheme.lavender,
        fill: MaisTheme.accentTint
      )
      Text(displayName)
        .font(.system(size: 16, weight: .semibold))
        .foregroundStyle(MaisTheme.ink)
      Text("在下方提问即可让主 Bot 主持讨论；只有选中上方成员标签才会限定发言范围。")
        .font(.system(size: 13))
        .foregroundStyle(MaisTheme.ink3)
        .multilineTextAlignment(.center)
        .padding(.horizontal, 12)
    }
    .frame(maxWidth: .infinity)
    .padding(.vertical, 36)
    .padding(.horizontal, 18)
    .maisCard(radius: 16)
    .padding(.top, 24)
  }

  // MARK: - Message Rendering

  @ViewBuilder
  private func messageView(_ message: GroupMessage, proxy: ScrollViewProxy) -> some View {
    let isHighlighted = highlightMessageId == message.id
    Group {
      if message.authorKind == "system" {
        Text(message.text)
          .font(.system(size: 11.5))
          .foregroundStyle(MaisTheme.ink3)
          .multilineTextAlignment(.center)
          .padding(.horizontal, 12)
          .padding(.vertical, 5)
          .background(MaisTheme.subtle.opacity(0.85), in: Capsule())
          .frame(maxWidth: .infinity)
      } else if message.kind == "call_card" {
        callCardView(message, proxy: proxy)
      } else if message.kind == "summary" {
        summaryCardView(message, proxy: proxy)
      } else if message.authorKind == "user" {
        userMessageView(message)
      } else {
        agentMessageView(message)
      }
    }
    .overlay {
      if isHighlighted {
        RoundedRectangle(cornerRadius: 16, style: .continuous)
          .strokeBorder(MaisTheme.lavender, lineWidth: 2)
          .padding(-3)
          .allowsHitTesting(false)
      }
    }
    .animation(.easeOut(duration: 0.2), value: isHighlighted)
  }

  private func callCardView(_ message: GroupMessage, proxy: ScrollViewProxy) -> some View {
    let cardCalls = message.callIds.compactMap { store.callsById[$0] }
    let repliedCount = cardCalls.reduce(0) { $0 + ($1.status == "replied" ? 1 : 0) }
    return VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 6) {
        Text(GroupChatLabels.cardOrigin(cardCalls))
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(MaisTheme.ink)
        Spacer(minLength: 6)
        Text("已回复 \(repliedCount)/\(cardCalls.count) · \(formatTime(message.createdAt))")
          .font(.system(size: 11.5).monospacedDigit())
          .foregroundStyle(MaisTheme.ink3)
      }

      if !message.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        MaisMarkdownBlocks(text: message.text, fontSize: 14, lineSpacing: 3.5)
      }

      if !cardCalls.isEmpty {
        VStack(alignment: .leading, spacing: 0) {
          ForEach(Array(cardCalls.enumerated()), id: \.element.id) { index, call in
            if index > 0 {
              MaisHairline().padding(.vertical, 9)
            }
            callRow(call, proxy: proxy)
          }
        }
      }
    }
    .padding(14)
    .maisCard(radius: 16)
  }

  private func callRow(_ call: GroupCall, proxy: ScrollViewProxy) -> some View {
    let member = store.membersById[call.memberId]
    let statusTint = callStatusColor(call.status)
    return VStack(alignment: .leading, spacing: 6) {
      Button {
        if call.status == "replied", let replyID = call.memberReplyMessageId {
          jumpToMessage(replyID, proxy: proxy)
        } else if let member {
          openMemberRawSession(member)
        }
      } label: {
        VStack(alignment: .leading, spacing: 4) {
          HStack(alignment: .center, spacing: 6) {
            Text("@\(call.memberLabel)")
              .font(.system(size: 14.5, weight: .bold))
              .foregroundStyle(MaisTheme.ink)
              .lineLimit(1)
            if let role = call.role, !role.isEmpty {
              Text(role)
                .font(.system(size: 10.5))
                .foregroundStyle(MaisTheme.ink2)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(MaisTheme.subtle, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
            }
            Spacer(minLength: 4)
            MaisPill(
              title: GroupChatLabels.callStatus(call.status),
              color: statusTint,
              tint: statusTint.opacity(0.14)
            )
          }
          Text(call.question)
            .font(.system(size: 13.5))
            .lineSpacing(2.5)
            .foregroundStyle(MaisTheme.ink2)
            .multilineTextAlignment(.leading)
          if let note = call.failureNote, !note.isEmpty {
            Text(note)
              .font(.system(size: 12))
              .foregroundStyle(MaisTheme.amber)
              .multilineTextAlignment(.leading)
          }
        }
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)

      if call.status == "unconfirmed" || call.status == "timeout" || member != nil {
        HStack(spacing: 8) {
          if call.status == "unconfirmed" {
            Button {
              Task { await store.refreshCall(call.callId) }
            } label: {
              Text("重新核实")
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(MaisTheme.amber)
                .padding(.horizontal, 9)
                .frame(height: 26)
                .background(MaisTheme.amberTint, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            }
            .buttonStyle(.plain)
            .disabled(store.busyCallIDs.contains(call.callId))
          }

          if call.status == "timeout" {
            Button {
              Task { await store.continueWaitCall(call.callId) }
            } label: {
              Text("继续等")
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(MaisTheme.lavender)
                .padding(.horizontal, 9)
                .frame(height: 26)
                .background(MaisTheme.accentSoft, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            }
            .buttonStyle(.plain)
            .disabled(store.busyCallIDs.contains(call.callId))
          }

          if let member {
            Button {
              openMemberRawSession(member)
            } label: {
              Text("去原会话处理")
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(MaisTheme.ink2)
                .padding(.horizontal, 9)
                .frame(height: 26)
                .background(MaisTheme.subtle, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            }
            .buttonStyle(.plain)
          }
          Spacer()
        }
      }
    }
  }

  private func summaryCardView(_ message: GroupMessage, proxy: ScrollViewProxy) -> some View {
    let version = message.summaryVersion ?? 1
    let latestVersion = store.latestSummaryVersion(for: message.roundId)
    let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
    return VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 6) {
        Text("主 Bot · 结论")
          .font(.system(size: 13.5, weight: .bold))
          .foregroundStyle(MaisTheme.lavender)
        Text("第 \(version) 版")
          .font(.system(size: 10.5, weight: .semibold))
          .foregroundStyle(MaisTheme.lavender)
          .padding(.horizontal, 6)
          .padding(.vertical, 2)
          .background(MaisTheme.accentSoft, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
        if version < latestVersion {
          Text("（已有更新版本）")
            .font(.system(size: 10.5))
            .foregroundStyle(MaisTheme.ink3)
        }
        Spacer(minLength: 4)
        Text(formatTime(message.createdAt))
          .font(.system(size: 11.5).monospacedDigit())
          .foregroundStyle(MaisTheme.ink3)
      }

      MaisMarkdownBlocks(text: message.text, fontSize: 15, lineSpacing: 4)

      if !message.quoteSnapshot.isEmpty {
        MaisHairline().padding(.top, 2)
        VStack(alignment: .leading, spacing: 6) {
          Text("结论来源（点击跳转原话）")
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(MaisTheme.ink3)
          ForEach(message.quoteSnapshot, id: \.messageId) { quote in
            Button {
              jumpToMessage(quote.messageId, proxy: proxy)
            } label: {
              HStack(alignment: .top, spacing: 8) {
                Text(quote.authorLabel)
                  .font(.system(size: 12, weight: .semibold))
                  .foregroundStyle(MaisTheme.ink)
                  .fixedSize(horizontal: true, vertical: false)
                Text(quote.textPreview)
                  .font(.system(size: 12))
                  .foregroundStyle(MaisTheme.ink2)
                  .lineLimit(2)
                  .frame(maxWidth: .infinity, alignment: .leading)
                Image(systemName: "arrow.right")
                  .font(.system(size: 11, weight: .medium))
                  .foregroundStyle(MaisTheme.ink3)
                  .padding(.top, 2)
              }
              .padding(.horizontal, 10)
              .padding(.vertical, 8)
              .background(MaisTheme.canvas.opacity(0.65), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
              .overlay {
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                  .strokeBorder(MaisTheme.line, lineWidth: 0.5)
                  .allowsHitTesting(false)
              }
            }
            .buttonStyle(.plain)
          }
        }
      }
    }
    .padding(14)
    .background(MaisTheme.card, in: shape)
    .overlay {
      shape.strokeBorder(MaisTheme.accentBorder, lineWidth: 1).allowsHitTesting(false)
    }
  }

  private func userMessageView(_ message: GroupMessage) -> some View {
    let shape = RoundedRectangle(cornerRadius: 20, style: .continuous)
    let badge = roundScopeBadge(for: message)
    return HStack(spacing: 0) {
      Spacer(minLength: 48)
      VStack(alignment: .trailing, spacing: 4) {
        HStack(spacing: 6) {
          if let badge {
            Text(badge)
              .font(.system(size: 10.5, weight: .medium))
              .foregroundStyle(MaisTheme.ink2)
              .padding(.horizontal, 7)
              .padding(.vertical, 2)
              .background(MaisTheme.subtle, in: Capsule())
          }
          Text("我 · \(formatTime(message.createdAt))")
            .font(.system(size: 11).monospacedDigit())
            .foregroundStyle(MaisTheme.ink3)
        }
        Text(message.text)
          .font(.system(size: 15))
          .lineSpacing(3)
          .foregroundStyle(MaisTheme.ink)
          .textSelection(.enabled)
          .padding(.horizontal, 14)
          .padding(.vertical, 10)
          .background(MaisTheme.userBubble, in: shape)
          .overlay {
            shape.strokeBorder(MaisTheme.lavender.opacity(0.20), lineWidth: 0.5).allowsHitTesting(false)
          }
          .contextMenu {
            Button {
              UIPasteboard.general.string = message.text
            } label: {
              Label("复制消息", systemImage: "doc.on.doc")
            }
          }
      }
    }
  }

  private func agentMessageView(_ message: GroupMessage) -> some View {
    let isHost = message.authorKind == "host"
    let member = message.memberId.flatMap { store.membersById[$0] }
    let shape = RoundedRectangle(cornerRadius: 16, style: .continuous)
    let nameText = isHost ? "主 Bot · \(message.authorLabel)" : message.authorLabel

    return VStack(alignment: .leading, spacing: 6) {
      HStack(alignment: .center, spacing: 6) {
        Text(nameText)
          .font(.system(size: 14.5, weight: .bold))
          .foregroundStyle(isHost ? Color.white : MaisTheme.ink)
          .padding(.horizontal, 9)
          .padding(.vertical, 3.5)
          .background(
            isHost ? MaisTheme.accent : MaisTheme.accentSoft,
            in: RoundedRectangle(cornerRadius: 8, style: .continuous)
          )
          .overlay {
            if !isHost {
              RoundedRectangle(cornerRadius: 8, style: .continuous)
                .strokeBorder(MaisTheme.accentBorder, lineWidth: 0.6)
                .allowsHitTesting(false)
            }
          }
          .lineLimit(1)

        if let role = message.roleLabel, !role.isEmpty {
          Text(role)
            .font(.system(size: 10.5))
            .foregroundStyle(MaisTheme.ink2)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(MaisTheme.subtle, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
        }

        if message.late {
          Text("补充")
            .font(.system(size: 10.5, weight: .medium))
            .foregroundStyle(MaisTheme.amber)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(MaisTheme.amberTint, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
        }

        Spacer(minLength: 4)

        Text(formatTime(message.createdAt))
          .font(.system(size: 11).monospacedDigit())
          .foregroundStyle(MaisTheme.ink3)
      }

      VStack(alignment: .leading, spacing: 8) {
        if let questionPreview = message.questionPreview, !questionPreview.isEmpty {
          HStack(spacing: 0) {
            Rectangle()
              .fill(MaisTheme.accent.opacity(0.65))
              .frame(width: 2)
            Text("↳ 回复：\(questionPreview)")
              .font(.system(size: 12))
              .foregroundStyle(MaisTheme.ink2)
              .lineLimit(2)
              .padding(.leading, 8)
          }
        }

        MaisMarkdownBlocks(text: message.text, fontSize: 15, lineSpacing: 3.5)
      }
      .padding(13)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(MaisTheme.card, in: shape)
      .overlay {
        shape.strokeBorder(MaisTheme.line, lineWidth: 0.5).allowsHitTesting(false)
      }
      .contextMenu {
        if message.authorKind == "member" {
          Button {
            startFollowup(message)
          } label: {
            Label("追问\(message.authorLabel)", systemImage: "arrowshape.turn.up.left")
          }
        } else {
          Button {
            quoteIds = [message.id]
          } label: {
            Label("引用此消息", systemImage: "quote.opening")
          }
        }
        if let member {
          Button {
            openMemberRawSession(member)
          } label: {
            Label("去原会话处理", systemImage: "arrow.up.right.square")
          }
        }
        Button {
          copyMessage(message)
        } label: {
          Label("复制全文", systemImage: "doc.on.doc")
        }
      }

      HStack(spacing: 14) {
        if message.authorKind == "member" {
          Button {
            startFollowup(message)
          } label: {
            HStack(spacing: 4) {
              Image(systemName: "arrowshape.turn.up.left")
                .font(.system(size: 11, weight: .medium))
              Text("追问\(message.authorLabel)")
                .font(.system(size: 12, weight: .medium))
            }
            .foregroundStyle(MaisTheme.ink2)
          }
          .buttonStyle(.plain)
        }

        Button {
          copyMessage(message)
        } label: {
          HStack(spacing: 4) {
            Image(systemName: copiedMessageId == message.id ? "checkmark" : "doc.on.doc")
              .font(.system(size: 11, weight: .medium))
            if copiedMessageId == message.id {
              Text("已复制").font(.system(size: 11.5, weight: .medium))
            }
          }
          .foregroundStyle(copiedMessageId == message.id ? MaisTheme.green : MaisTheme.ink3)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("复制消息")
        Spacer()
      }
      .padding(.horizontal, 4)
    }
    .padding(.trailing, 24)
  }

  // MARK: - Composer Tray

  private func composerTray(proxy: ScrollViewProxy) -> some View {
    VStack(spacing: 8) {
      if let error = store.error {
        HStack(spacing: 8) {
          Image(systemName: "exclamationmark.triangle")
            .font(.system(size: 12.5))
            .foregroundStyle(MaisTheme.amber)
          Text(error)
            .font(.system(size: 12))
            .foregroundStyle(MaisTheme.amber)
            .lineLimit(3)
            .frame(maxWidth: .infinity, alignment: .leading)
          if appendRejectedCanQueue {
            Button("改为下一议题") {
              Task { await submit(overrideAppend: false, proxy: proxy) }
            }
            .font(.system(size: 11.5, weight: .semibold))
            .foregroundStyle(.white)
            .padding(.horizontal, 8)
            .frame(height: 26)
            .background(MaisTheme.accent, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            .buttonStyle(.plain)
          }
          Button {
            store.error = nil
          } label: {
            Image(systemName: "xmark")
              .font(.system(size: 11.5, weight: .semibold))
              .foregroundStyle(MaisTheme.ink3)
          }
          .buttonStyle(.plain)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(MaisTheme.amberTint, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
        .padding(.horizontal, 12)
      }

      if let round = store.interventionRound {
        interventionBar(round)
          .padding(.horizontal, 12)
      }

      if !chipMemberIds.isEmpty || scopeKind == .host || scopeKind == .all || appendMode || !quotedItems.isEmpty {
        structuredChipsRow
      }

      quickMemberStrip

      if effectiveScopeKind != .auto {
        HStack(spacing: 4) {
          Text("本轮范围：\(GroupChatLabels.scopePreview(scopeKind: effectiveScopeKind, memberIds: effectiveMemberIds, members: store.activeMembers))")
            .font(.system(size: 11.5))
            .foregroundStyle(MaisTheme.lavender)
            .lineLimit(1)
          Spacer()
        }
        .padding(.horizontal, 14)
      }

      HStack(alignment: .bottom, spacing: 8) {
        TextField("交给主 Bot 分工，或 @ 指定成员", text: $draftText, axis: .vertical)
          .font(.system(size: 15))
          .foregroundStyle(MaisTheme.ink)
          .lineLimit(1...5)
          .padding(.horizontal, 8)
          .padding(.vertical, 8)
          .frame(minHeight: 38)

        Button {
          Task { await submit(proxy: proxy) }
        } label: {
          ZStack {
            Circle()
              .fill(canSend ? MaisTheme.accent : MaisTheme.subtle)
              .frame(width: 34, height: 34)
            if store.sending {
              ProgressView().controlSize(.small).tint(.white)
            } else {
              Image(systemName: "arrow.up")
                .font(.system(size: 15, weight: .bold))
                .foregroundStyle(canSend ? Color.white : MaisTheme.ink3)
            }
          }
        }
        .buttonStyle(.plain)
        .disabled(!canSend)
        .accessibilityLabel("发送群消息")
      }
      .padding(6)
      .background(MaisTheme.composerCard, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
      .overlay {
        RoundedRectangle(cornerRadius: 20, style: .continuous)
          .strokeBorder(MaisTheme.lineStrong, lineWidth: 0.5)
          .allowsHitTesting(false)
      }
      .padding(.horizontal, 12)
    }
    .padding(.top, 8)
    .padding(.bottom, 8)
    .background(MaisTheme.tray)
    .overlay(alignment: .top) { MaisHairline() }
  }

  private var canSend: Bool {
    !draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !store.sending
  }

  private func interventionBar(_ round: GroupRound) -> some View {
    let busy = store.busyRoundIDs.contains(round.roundId)
    return ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 8) {
        Text(GroupChatLabels.roundStatus(round.status))
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(MaisTheme.ink2)
          .padding(.horizontal, 8)
          .frame(height: 26)
          .background(MaisTheme.subtle, in: Capsule())

        if round.hasLateReplies {
          Text("有迟到补充回复")
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(MaisTheme.amber)
        }

        if round.status == "planning" || round.status == "collecting" {
          Button {
            appendMode.toggle()
          } label: {
            Text("补充点名")
              .font(.system(size: 11.5, weight: .semibold))
              .foregroundStyle(appendMode ? Color.white : MaisTheme.ink)
              .padding(.horizontal, 10)
              .frame(height: 26)
              .background(appendMode ? MaisTheme.accent : MaisTheme.card, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
              .overlay {
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                  .strokeBorder(appendMode ? MaisTheme.accentBright : MaisTheme.lineStrong, lineWidth: 0.5)
              }
          }
          .buttonStyle(.plain)

          if round.activeHostTurnId == nil {
            Button("现在总结") {
              Task { await store.roundAction(round.roundId, action: "summarize") }
            }
            .buttonStyle(MaisButtonStyle(kind: .secondary, size: .small, pill: false))
            .disabled(busy)
          }

          Button("结束本轮") {
            Task { await store.roundAction(round.roundId, action: "end") }
          }
          .buttonStyle(MaisButtonStyle(kind: .quiet, size: .small, pill: false))
          .disabled(busy)
        } else if round.status == "failed" {
          Button("重试") {
            Task { await store.roundAction(round.roundId, action: "retry") }
          }
          .buttonStyle(MaisButtonStyle(kind: .tintedPrimary, size: .small, pill: false))
          .disabled(busy)
        } else if round.hasLateReplies {
          Button("更新总结") {
            Task { await store.roundAction(round.roundId, action: "summarize") }
          }
          .buttonStyle(MaisButtonStyle(kind: .tintedPrimary, size: .small, pill: false))
          .disabled(busy)
        }
      }
    }
  }

  private var structuredChipsRow: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 6) {
        if appendMode {
          removableChip(title: "补充点名到当前议题", accent: true) {
            appendMode = false
          }
        }
        if scopeKind == .host {
          removableChip(title: "仅主 Bot", accent: true) {
            scopeKind = .auto
          }
        } else if scopeKind == .all {
          removableChip(title: "全员回答", accent: true) {
            scopeKind = .auto
          }
        }
        ForEach(chipMemberIds, id: \.self) { memberId in
          removableChip(title: memberChipLabel(memberId), accent: true) {
            removeChip(memberId)
          }
        }
        ForEach(quotedItems, id: \.messageId) { quote in
          removableChip(title: "引用 \(quote.authorLabel)：\(String(quote.textPreview.prefix(16)))", accent: false) {
            quoteIds.removeAll { $0 == quote.messageId }
          }
        }
      }
      .padding(.horizontal, 12)
    }
  }

  private func removableChip(title: String, accent: Bool, onRemove: @escaping () -> Void) -> some View {
    HStack(spacing: 5) {
      Text(title)
        .font(.system(size: 11.5, weight: .medium))
        .lineLimit(1)
      Button(action: onRemove) {
        Image(systemName: "xmark")
          .font(.system(size: 9.5, weight: .bold))
      }
      .buttonStyle(.plain)
    }
    .foregroundStyle(accent ? MaisTheme.lavender : MaisTheme.ink2)
    .padding(.horizontal, 9)
    .frame(height: 26)
    .background(accent ? MaisTheme.accentSoft : MaisTheme.subtle, in: Capsule())
    .overlay {
      Capsule().strokeBorder(accent ? MaisTheme.accentBorder : MaisTheme.line, lineWidth: 0.5)
    }
  }

  private var quickMemberStrip: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 6) {
        Button {
          showScopePicker = true
        } label: {
          HStack(spacing: 3) {
            Text("@")
              .font(.system(size: 13, weight: .bold))
            Text("指定")
              .font(.system(size: 12, weight: .medium))
          }
          .foregroundStyle(effectiveScopeKind == .auto ? MaisTheme.ink2 : MaisTheme.lavender)
          .padding(.horizontal, 10)
          .frame(height: 28)
          .background(effectiveScopeKind == .auto ? MaisTheme.subtle : MaisTheme.accentSoft, in: Capsule())
          .overlay {
            Capsule()
              .strokeBorder(effectiveScopeKind == .auto ? MaisTheme.line : MaisTheme.accentBorder, lineWidth: 0.5)
          }
        }
        .buttonStyle(.plain)

        ForEach(store.activeMembers) { member in
          let selected = chipMemberIds.contains(member.memberId)
          Button {
            if selected { removeChip(member.memberId) }
            else { addChip(member.memberId) }
          } label: {
            Text(memberChipLabel(member.memberId))
              .font(.system(size: 12, weight: selected ? .semibold : .medium))
              .foregroundStyle(selected ? MaisTheme.lavender : MaisTheme.ink2)
              .padding(.horizontal, 10)
              .frame(height: 28)
              .background(selected ? MaisTheme.accentSoft : Color.clear, in: Capsule())
              .overlay {
                Capsule()
                  .strokeBorder(selected ? MaisTheme.accentBorder : MaisTheme.line, lineWidth: 0.5)
              }
          }
          .buttonStyle(.plain)
        }
      }
      .padding(.horizontal, 12)
    }
  }

  // MARK: - Sheets

  private var scopePickerSheet: some View {
    NavigationStack {
      List {
        Section("快捷范围") {
          Button {
            scopeKind = .auto
            chipMemberIds = []
            showScopePicker = false
          } label: {
            HStack {
              Text("由主 Bot 按需分工")
                .foregroundStyle(MaisTheme.ink)
              Spacer()
              if effectiveScopeKind == .auto {
                Image(systemName: "checkmark").foregroundStyle(MaisTheme.lavender)
              }
            }
          }
          Button {
            scopeKind = .host
            chipMemberIds = []
            showScopePicker = false
          } label: {
            HStack {
              Text("仅主 Bot")
                .foregroundStyle(MaisTheme.ink)
              Spacer()
              if scopeKind == .host {
                Image(systemName: "checkmark").foregroundStyle(MaisTheme.lavender)
              }
            }
          }
          Button {
            scopeKind = .all
            chipMemberIds = []
            showScopePicker = false
          } label: {
            HStack {
              Text("全员回答（所有团队成员）")
                .foregroundStyle(MaisTheme.ink)
              Spacer()
              if scopeKind == .all {
                Image(systemName: "checkmark").foregroundStyle(MaisTheme.lavender)
              }
            }
          }
        }

        Section("团队成员") {
          ForEach(store.activeMembers) { member in
            let selected = chipMemberIds.contains(member.memberId)
            Button {
              if selected { removeChip(member.memberId) }
              else { addChip(member.memberId) }
            } label: {
              HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 2) {
                  Text(memberChipLabel(member.memberId))
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(MaisTheme.ink)
                  Text("\(member.role ?? "已加入 Bot") · \(member.contextMode == "dedicated" ? "专用上下文" : "原会话")")
                    .font(.system(size: 12))
                    .foregroundStyle(MaisTheme.ink2)
                }
                Spacer()
                if selected {
                  Image(systemName: "checkmark.circle.fill")
                    .foregroundStyle(MaisTheme.lavender)
                }
              }
            }
          }
        }
      }
      .scrollContentBackground(.hidden)
      .background(MaisTheme.desk)
      .navigationTitle("指定发言范围")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .confirmationAction) {
          Button("完成") { showScopePicker = false }
        }
      }
    }
    .preferredColorScheme(.dark)
    .presentationDetents([.medium, .large])
  }

  private var progressSheet: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 10) {
          if let round = store.progressCardRound {
            HStack {
              MaisPill(title: GroupChatLabels.roundStatus(round.status), color: MaisTheme.lavender)
              Spacer()
              Text(activeProgressText)
                .font(.system(size: 12.5).monospacedDigit())
                .foregroundStyle(MaisTheme.ink2)
            }
            .padding(.bottom, 4)
          }

          let list = store.progressCardCalls
          if list.isEmpty {
            Text("当前议题暂无点名记录。")
              .font(.system(size: 14))
              .foregroundStyle(MaisTheme.ink3)
              .frame(maxWidth: .infinity)
              .padding(.vertical, 40)
          } else {
            ForEach(list) { call in
              let tint = callStatusColor(call.status)
              VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 6) {
                  Text("@\(call.memberLabel)")
                    .font(.system(size: 14.5, weight: .bold))
                    .foregroundStyle(MaisTheme.ink)
                  Spacer()
                  MaisPill(title: GroupChatLabels.callStatus(call.status), color: tint, tint: tint.opacity(0.14))
                }
                Text(call.question)
                  .font(.system(size: 13))
                  .foregroundStyle(MaisTheme.ink2)
                if let note = call.failureNote, !note.isEmpty {
                  Text(note)
                    .font(.system(size: 12))
                    .foregroundStyle(MaisTheme.amber)
                }
                HStack(spacing: 8) {
                  if call.status == "unconfirmed" {
                    Button("重新核实") {
                      Task { await store.refreshCall(call.callId) }
                    }
                    .buttonStyle(MaisButtonStyle(kind: .secondary, size: .small, pill: false))
                  }
                  if call.status == "timeout" {
                    Button("继续等") {
                      Task { await store.continueWaitCall(call.callId) }
                    }
                    .buttonStyle(MaisButtonStyle(kind: .tintedPrimary, size: .small, pill: false))
                  }
                  if let member = store.membersById[call.memberId] {
                    Button("去原会话处理") {
                      showProgressSheet = false
                      openMemberRawSession(member)
                    }
                    .buttonStyle(MaisButtonStyle(kind: .quiet, size: .small, pill: false))
                  }
                }
              }
              .padding(12)
              .maisCard(radius: 14)
            }
          }
        }
        .padding(16)
      }
      .background(MaisTheme.desk)
      .navigationTitle("本轮点名进度")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .confirmationAction) {
          Button("关闭") { showProgressSheet = false }
        }
      }
    }
    .preferredColorScheme(.dark)
    .presentationDetents([.medium, .large])
  }

  // MARK: - Helpers & Actions

  private func memberChipLabel(_ memberId: String) -> String {
    guard let member = store.membersById[memberId] else { return "@已移出成员" }
    if duplicateMemberLabels.contains(member.label) {
      let nodeName = nodeNamesByID[member.serverId] ?? member.serverId
      return "@\(member.label)（\(nodeName)）"
    }
    return "@\(member.label)"
  }

  private func roundScopeBadge(for message: GroupMessage) -> String? {
    guard let roundId = message.roundId, let round = store.roundsById[roundId] else { return nil }
    if round.scopeKind == "host" { return "仅主 Bot" }
    if round.scopeKind == "all" { return "全员回答" }
    if round.scopeKind == "members" && !round.scopeMemberIds.isEmpty {
      return round.scopeMemberIds.map { memberChipLabel($0) }.joined(separator: "、")
    }
    return nil
  }

  private func callStatusColor(_ status: String) -> Color {
    switch status {
    case "replied": MaisTheme.green
    case "dispatched", "waiting_idle", "pending": MaisTheme.cyan
    case "timeout", "unconfirmed": MaisTheme.amber
    case "offline", "stopped": MaisTheme.ink3
    default: MaisTheme.ink2
    }
  }

  private func formatTime(_ ms: Double) -> String {
    Self.timeFormatter.string(from: Date(timeIntervalSince1970: ms / 1_000))
  }

  private func copyMessage(_ message: GroupMessage) {
    UIPasteboard.general.string = message.text
    copiedMessageId = message.id
    Task { @MainActor in
      try? await Task.sleep(for: .milliseconds(1600))
      if copiedMessageId == message.id { copiedMessageId = nil }
    }
  }

  private func addChip(_ memberId: String) {
    if scopeKind != .members {
      scopeKind = .members
      chipMemberIds = []
    }
    if !chipMemberIds.contains(memberId) {
      chipMemberIds.append(memberId)
    }
  }

  private func removeChip(_ memberId: String) {
    chipMemberIds.removeAll { $0 == memberId }
    if chipMemberIds.isEmpty { scopeKind = .auto }
  }

  private func startFollowup(_ message: GroupMessage) {
    if let memberId = message.memberId, store.membersById[memberId] != nil {
      scopeKind = .members
      chipMemberIds = [memberId]
    } else {
      scopeKind = .host
      chipMemberIds = []
    }
    quoteIds = [message.id]
    appendMode = false
  }

  private func openMemberRawSession(_ member: GroupMember) {
    let node = nodes.first(where: { $0.serverId == member.serverId })
      ?? HubNode(serverId: member.serverId, displayName: member.serverId, status: "offline", dshCapabilities: nil)
    let session = NodeSession(
      serverId: member.serverId,
      sessionId: member.sessionId,
      running: false,
      title: member.label,
      origin: nil,
      parentSessionId: nil
    )
    openRawSession = RawSessionDestination(node: node, session: session, title: member.label)
  }

  private func submit(overrideAppend: Bool? = nil, proxy: ScrollViewProxy) async {
    let text = draftText.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty, !store.sending else { return }
    let append = overrideAppend ?? (appendMode && store.activeRound != nil)
    let ok = await store.sendMessage(
      text: text,
      scopeKind: effectiveScopeKind,
      memberIds: effectiveMemberIds,
      quoteMessageIds: quoteIds,
      append: append
    )
    if ok {
      draftText = ""
      scopeKind = .auto
      chipMemberIds = []
      quoteIds = []
      appendMode = false
      stickToBottom = true
      withAnimation(.easeOut(duration: 0.2)) {
        proxy.scrollTo("group-bottom", anchor: .bottom)
      }
    }
  }

  private func jumpToMessage(_ messageId: String, proxy: ScrollViewProxy) {
    Task { @MainActor in
      var guardCount = 0
      while !store.messages.contains(where: { $0.id == messageId }) && store.hasMoreMessages && guardCount < 20 {
        guardCount += 1
        let loaded = await store.loadOlder()
        if !loaded { break }
      }
      guard store.messages.contains(where: { $0.id == messageId }) else { return }
      stickToBottom = false
      withAnimation(.easeInOut(duration: 0.25)) {
        proxy.scrollTo(messageId, anchor: .center)
      }
      highlightMessageId = messageId
      highlightTask?.cancel()
      highlightTask = Task { @MainActor in
        try? await Task.sleep(for: .milliseconds(2400))
        if highlightMessageId == messageId {
          highlightMessageId = nil
        }
      }
    }
  }
}

// MARK: - Group Members Sheet

private struct GroupMembersSheet: View {
  private enum PanelTab: String, CaseIterable {
    case list = "当前成员"
    case add = "添加成员"
  }

  @ObservedObject var store: GroupChatStore
  let nodes: [HubNode]
  let joinedBots: [JoinedBotSession]
  let onRefreshJoinedBots: () async -> Void
  let onOpenRawSession: (GroupMember) -> Void

  @Environment(\.dismiss) private var dismiss
  @State private var tab: PanelTab = .list
  @State private var addPicks: Set<String> = []
  @State private var addDedicated: Set<String> = []
  @State private var busy = false
  @State private var errorText: String?
  @State private var confirmRemoveId: String?

  private var nodeNamesByID: [String: String] {
    Dictionary(nodes.map { ($0.serverId, $0.displayName) }, uniquingKeysWith: { first, _ in first })
  }

  private var addCandidates: [JoinedBotSession] {
    let existing = Set(store.activeMembers.map { "\($0.shareId):\($0.serverId):\($0.sessionId)" })
    let existingOriginalShares = Set(store.activeMembers.filter { $0.contextMode == "original" }.map(\.shareId))
    return joinedBots.filter { bot in
      bot.canSend
        && !existingOriginalShares.contains(bot.shareId)
        && !existing.contains("\(bot.shareId):\(bot.serverId):\(bot.sessionId)")
    }
  }

  var body: some View {
    NavigationStack {
      VStack(spacing: 12) {
        MaisSegmentedControl(
          selection: $tab,
          options: PanelTab.allCases,
          title: { $0.rawValue },
          badge: { item in
            item == .list ? "\(store.activeMembers.count)" : nil
          }
        )
        .padding(.horizontal, 16)
        .padding(.top, 8)

        if let errorText {
          Text(errorText)
            .font(.system(size: 12.5))
            .foregroundStyle(MaisTheme.error)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(10)
            .background(MaisTheme.errorTint, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .padding(.horizontal, 16)
        }

        ScrollView {
          VStack(spacing: 10) {
            if tab == .list {
              ForEach(store.activeMembers) { member in
                memberCard(member)
              }
            } else {
              if addCandidates.isEmpty {
                Text("没有更多可加入的已授权团队 Bot。")
                  .font(.system(size: 13.5))
                  .foregroundStyle(MaisTheme.ink3)
                  .frame(maxWidth: .infinity)
                  .padding(.vertical, 36)
              } else {
                ForEach(addCandidates, id: \.shareId) { bot in
                  candidateCard(bot)
                }
                Button {
                  Task { await addSelected() }
                } label: {
                  Text(busy ? "添加中…" : "添加所选成员（\(addPicks.count)）")
                    .frame(maxWidth: .infinity)
                }
                .buttonStyle(MaisButtonStyle(kind: .primary, size: .large, fill: true))
                .disabled(addPicks.isEmpty || busy)
                .padding(.top, 6)
              }
            }
          }
          .padding(.horizontal, 16)
          .padding(.bottom, 24)
        }
      }
      .background(MaisTheme.desk)
      .navigationTitle("群成员")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .confirmationAction) {
          Button("完成") { dismiss() }
        }
      }
      .task {
        await onRefreshJoinedBots()
      }
    }
    .preferredColorScheme(.dark)
    .presentationDetents([.medium, .large])
  }

  private func memberCard(_ member: GroupMember) -> some View {
    let nodeName = nodeNamesByID[member.serverId] ?? member.serverId
    let confirming = confirmRemoveId == member.memberId
    return VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 6) {
        Text(member.label)
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(MaisTheme.ink)
        Text(member.role ?? "已加入 Bot")
          .font(.system(size: 10.5))
          .foregroundStyle(MaisTheme.ink2)
          .padding(.horizontal, 6)
          .padding(.vertical, 2)
          .background(MaisTheme.subtle, in: RoundedRectangle(cornerRadius: 5, style: .continuous))
        Text(member.contextMode == "dedicated" ? "专用上下文" : "原会话")
          .font(.system(size: 10.5, weight: .medium))
          .foregroundStyle(MaisTheme.lavender)
        Spacer()
      }
      Text(nodeName)
        .font(.system(size: 12.5))
        .foregroundStyle(MaisTheme.ink3)
      HStack(spacing: 12) {
        Button("去原会话处理") {
          onOpenRawSession(member)
        }
        .font(.system(size: 12.5, weight: .medium))
        .foregroundStyle(MaisTheme.lavender)
        .buttonStyle(.plain)

        Button(confirming ? "确认移出（停止未完成派发）" : "移出群") {
          if !confirming {
            confirmRemoveId = member.memberId
          } else {
            Task { await remove(member.memberId) }
          }
        }
        .font(.system(size: 12.5, weight: .medium))
        .foregroundStyle(MaisTheme.error)
        .buttonStyle(.plain)
        .disabled(busy)
      }
    }
    .padding(13)
    .frame(maxWidth: .infinity, alignment: .leading)
    .maisCard(radius: 14)
  }

  private func candidateCard(_ bot: JoinedBotSession) -> some View {
    let checked = addPicks.contains(bot.shareId)
    let dedicated = addDedicated.contains(bot.shareId)
    let nodeName = nodeNamesByID[bot.serverId] ?? bot.serverId
    return VStack(alignment: .leading, spacing: 8) {
      Button {
        if checked {
          addPicks.remove(bot.shareId)
          addDedicated.remove(bot.shareId)
        } else {
          addPicks.insert(bot.shareId)
        }
      } label: {
        HStack(spacing: 10) {
          Image(systemName: checked ? "checkmark.circle.fill" : "circle")
            .font(.system(size: 18))
            .foregroundStyle(checked ? MaisTheme.lavender : MaisTheme.ink3)
          VStack(alignment: .leading, spacing: 2) {
            Text(bot.displayName)
              .font(.system(size: 14.5, weight: .semibold))
              .foregroundStyle(MaisTheme.ink)
            Text("\(nodeName) · \(bot.role ?? "已加入 Bot") · \(bot.online ? "在线" : "离线")")
              .font(.system(size: 12))
              .foregroundStyle(MaisTheme.ink2)
          }
          Spacer()
        }
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)

      if checked {
        Toggle(isOn: Binding(
          get: { dedicated },
          set: { isOn in
            if isOn { addDedicated.insert(bot.shareId) }
            else { addDedicated.remove(bot.shareId) }
          }
        )) {
          Text("专为本群新建上下文")
            .font(.system(size: 12.5))
            .foregroundStyle(MaisTheme.ink2)
        }
        .tint(MaisTheme.accent)
      }
    }
    .padding(12)
    .maisCard(radius: 14)
  }

  private func addSelected() async {
    guard !addPicks.isEmpty, !busy else { return }
    busy = true
    errorText = nil
    defer { busy = false }
    do {
      let drafts = addPicks.map { shareId in
        GroupMemberDraft(shareId: shareId, contextMode: addDedicated.contains(shareId) ? .dedicated : .original)
      }
      try await store.addMembers(drafts)
      addPicks.removeAll()
      addDedicated.removeAll()
      tab = .list
    } catch {
      errorText = error.localizedDescription
    }
  }

  private func remove(_ memberId: String) async {
    guard !busy else { return }
    busy = true
    errorText = nil
    defer { busy = false }
    do {
      try await store.removeMember(memberId)
      confirmRemoveId = nil
    } catch {
      errorText = error.localizedDescription
    }
  }
}

// MARK: - Create Group Sheet

struct GroupCreateSheet: View {
  let client: HubClient
  let nodes: [HubNode]
  let joinedBots: [JoinedBotSession]
  let onRefreshJoinedBots: () async -> Void
  let onCreated: (GroupInfo) -> Void

  @Environment(\.dismiss) private var dismiss
  @State private var name = ""
  @State private var selectedShareIds: Set<String> = []
  @State private var dedicatedShareIds: Set<String> = []
  @State private var submitting = false
  @State private var errorText: String?

  private var nodeNamesByID: [String: String] {
    Dictionary(nodes.map { ($0.serverId, $0.displayName) }, uniquingKeysWith: { first, _ in first })
  }

  private var canSubmit: Bool {
    let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
    return !trimmed.isEmpty && trimmed.count <= 60 && !selectedShareIds.isEmpty && selectedShareIds.count <= 20 && !submitting
  }

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 16) {
          VStack(alignment: .leading, spacing: 6) {
            Text("群名")
              .font(.system(size: 12.5, weight: .semibold))
              .foregroundStyle(MaisTheme.ink2)
            TextField("例如：0.0.5 发布评估", text: $name)
              .font(.system(size: 15))
              .foregroundStyle(MaisTheme.ink)
              .padding(.horizontal, 13)
              .frame(height: 44)
              .background(MaisTheme.card, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
              .overlay {
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                  .strokeBorder(MaisTheme.lineStrong, lineWidth: 0.5)
              }
              .disabled(submitting)
          }

          HStack(spacing: 12) {
            MaisIconTile(size: 36, radius: 10, symbol: "sparkles", tint: MaisTheme.lavender, fill: MaisTheme.accentTint)
            VStack(alignment: .leading, spacing: 2) {
              Text("主 Bot")
                .font(.system(size: 14.5, weight: .semibold))
                .foregroundStyle(MaisTheme.ink)
              Text("固定主持人 · 负责分工、追问与总结")
                .font(.system(size: 12))
                .foregroundStyle(MaisTheme.ink2)
            }
            Spacer()
            MaisPill(title: "固定", color: MaisTheme.lavender)
          }
          .padding(12)
          .maisCard(radius: 14)

          VStack(alignment: .leading, spacing: 8) {
            HStack {
              Text("选择团队 Bot（已选 \(selectedShareIds.count)/20）")
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(MaisTheme.ink2)
              Spacer()
            }

            if joinedBots.isEmpty {
              Text("暂无已加入的 Bot，请先在「节点」中将 Bot 加入 Mais Bot。")
                .font(.system(size: 13))
                .foregroundStyle(MaisTheme.ink3)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 24)
                .maisCard(radius: 14)
            } else {
              ForEach(joinedBots, id: \.shareId) { bot in
                botRow(bot)
              }
            }
          }

          Text("发送群消息即允许主 Bot 在本群内按需点名，可用 @ 限定范围。默认复用原会话上下文，也可为成员单独创建专用上下文。")
            .font(.system(size: 12))
            .lineSpacing(2.5)
            .foregroundStyle(MaisTheme.ink3)

          if let errorText {
            Text(errorText)
              .font(.system(size: 12.5))
              .foregroundStyle(MaisTheme.error)
              .padding(10)
              .frame(maxWidth: .infinity, alignment: .leading)
              .background(MaisTheme.errorTint, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
          }
        }
        .padding(16)
      }
      .background(MaisTheme.desk)
      .navigationTitle("新建群聊")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("取消") { dismiss() }
            .disabled(submitting)
        }
        ToolbarItem(placement: .confirmationAction) {
          Button(submitting ? "创建中…" : "创建") {
            Task { await submit() }
          }
          .disabled(!canSubmit)
        }
      }
      .task {
        await onRefreshJoinedBots()
      }
    }
    .preferredColorScheme(.dark)
  }

  private func botRow(_ bot: JoinedBotSession) -> some View {
    let checked = selectedShareIds.contains(bot.shareId)
    let dedicated = dedicatedShareIds.contains(bot.shareId)
    let nodeName = nodeNamesByID[bot.serverId] ?? bot.serverId
    return VStack(alignment: .leading, spacing: 8) {
      Button {
        guard bot.canSend, !submitting else { return }
        if checked {
          selectedShareIds.remove(bot.shareId)
          dedicatedShareIds.remove(bot.shareId)
        } else if selectedShareIds.count < 20 {
          selectedShareIds.insert(bot.shareId)
        }
      } label: {
        HStack(spacing: 10) {
          Image(systemName: checked ? "checkmark.circle.fill" : "circle")
            .font(.system(size: 18))
            .foregroundStyle(checked ? MaisTheme.lavender : (bot.canSend ? MaisTheme.ink3 : MaisTheme.ink3.opacity(0.45)))
          VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
              Text(bot.displayName)
                .font(.system(size: 14.5, weight: .semibold))
                .foregroundStyle(bot.canSend ? MaisTheme.ink : MaisTheme.ink3)
              Text(bot.role ?? "已加入 Bot")
                .font(.system(size: 10.5))
                .foregroundStyle(MaisTheme.ink2)
                .padding(.horizontal, 6)
                .padding(.vertical, 1.5)
                .background(MaisTheme.subtle, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
            }
            Text("\(nodeName) · \(bot.online ? "在线" : "离线")\(bot.canSend ? "" : " · 只读")")
              .font(.system(size: 12))
              .foregroundStyle(MaisTheme.ink2)
          }
          Spacer()
        }
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .disabled(!bot.canSend || submitting)

      if checked {
        Toggle(isOn: Binding(
          get: { dedicated },
          set: { isOn in
            if isOn { dedicatedShareIds.insert(bot.shareId) }
            else { dedicatedShareIds.remove(bot.shareId) }
          }
        )) {
          Text("专为本群新建上下文")
            .font(.system(size: 12.5))
            .foregroundStyle(MaisTheme.ink2)
        }
        .tint(MaisTheme.accent)
        .disabled(submitting)
      }
    }
    .padding(12)
    .maisCard(radius: 14)
    .opacity(bot.canSend ? 1 : 0.65)
  }

  private func submit() async {
    guard canSubmit else { return }
    submitting = true
    errorText = nil
    let api = GroupChatClient(client: client)
    let drafts = selectedShareIds.map { shareId in
      GroupMemberDraft(shareId: shareId, contextMode: dedicatedShareIds.contains(shareId) ? .dedicated : .original)
    }
    do {
      let result = try await api.createGroup(
        name: name.trimmingCharacters(in: .whitespacesAndNewlines),
        members: drafts
      )
      onCreated(result.group)
      dismiss()
    } catch {
      errorText = error.localizedDescription
      submitting = false
    }
  }
}
