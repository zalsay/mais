import ImageIO
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers

struct ChatScreen: View {
  private struct ScrollUpdate: Equatable {
    let messageCount: Int
    let lastRowID: String?
    let lastMessageLength: Int?
    let streamingLength: Int?
    let thinking: Bool
    let hasApproval: Bool
    let hasQuestion: Bool
  }

  private struct ActionNotice: Equatable {
    let id = UUID()
    let text: String
    let isError: Bool
  }

  let title: String
  let active: Bool
  private let isSelected: Bool
  private let collapsesHeader: Bool
  private let client: HubClient
  private let expire: () -> Void
  private let nodeInfo: HubNode?
  private let nodeSession: NodeSession?
  private let onMembershipChanged: ((Bool) -> Void)?
  private let onRemovedFromRecent: (() -> Void)?
  @Environment(\.dismiss) private var dismiss
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @StateObject private var chat: ChatStore
  @State private var followsLatest = true
  @State private var isNearBottom = true
  @State private var timelineIsScrolling = false
  @State private var headerCollapsed = false
  @FocusState private var composerFocused: Bool
  @State private var scrollSettleTask: Task<Void, Never>?
  @State private var isJoinedMaisBot: Bool
  @State private var isInRecentList = true
  @State private var menuActionBusy = false
  @State private var actionNotice: ActionNotice?

  init(
    title: String,
    client: HubClient,
    target: ChatStore.Target,
    active: Bool,
    isSelected: Bool = true,
    initialJoined: Bool = false,
    onMembershipChanged: ((Bool) -> Void)? = nil,
    onRemovedFromRecent: (() -> Void)? = nil,
    expire: @escaping () -> Void
  ) {
    self.title = title
    self.active = active
    self.isSelected = isSelected
    self.client = client
    self.expire = expire
    self.onMembershipChanged = onMembershipChanged
    self.onRemovedFromRecent = onRemovedFromRecent
    if case .node(let node, let session) = target {
      nodeInfo = node
      nodeSession = session
    } else {
      nodeInfo = nil
      nodeSession = nil
    }
    if #available(iOS 18, *), case .bot = target {
      collapsesHeader = true
    } else {
      collapsesHeader = false
    }
    _isJoinedMaisBot = State(initialValue: initialJoined)
    _chat = StateObject(wrappedValue: ChatStore(client: client, target: target, expire: expire))
  }

  private var contextLabel: String {
    nodeInfo?.displayName ?? "Mais 主 Bot"
  }

  private var connectionTitle: String {
    if chat.connected { return chat.running ? "生成中" : "在线" }
    return chat.connecting ? "连接中" : "未连接"
  }

  private var connectionColor: Color {
    if chat.connected { return chat.running ? MaisTheme.cyan : MaisTheme.green }
    return MaisTheme.ink3
  }

  var body: some View {
    VStack(spacing: 0) {
      if nodeSession != nil {
        Color.clear.frame(height: 50).accessibilityHidden(true)
      } else if collapsesHeader {
        Color.clear.frame(height: headerCollapsed ? 0 : 48).accessibilityHidden(true)
      } else {
        Color.clear.frame(height: 48).accessibilityHidden(true)
      }

      if let notice = chat.notice {
        noticeBanner(
          text: notice,
          isError: true,
          actionTitle: (!chat.connected && !chat.connecting && !chat.unassigned) ? "重试" : nil,
          action: { chat.retry() }
        )
        .padding(.horizontal, 16)
        .padding(.top, 6)
      }

      if let notice = actionNotice {
        noticeBanner(text: notice.text, isError: notice.isError, dismissAction: {
          actionNotice = nil
        })
        .padding(.horizontal, 16)
        .padding(.top, 6)
      }

      timeline

      if !chat.unassigned {
        ChatComposer(
          canSend: chat.canSend,
          canStop: chat.canStop,
          running: chat.running,
          stopping: chat.stopping,
          sending: chat.sending,
          supportsNonTextFiles: chat.supportsNonTextFiles,
          contextLabel: contextLabel,
          statusTitle: connectionTitle,
          statusColor: connectionColor,
          focused: $composerFocused,
          onSend: { text, attachments in
            followsLatest = true
            return await chat.send(text: text, attachments: attachments)
          },
          onStop: { await chat.stop() }
        )
      }
    }
    .overlay(alignment: .top) {
      if let nodeSession {
        nodeTopBar(for: nodeSession)
          .background(alignment: .top) {
            MaisTopBarFade(color: MaisTheme.canvas, height: 74)
          }
      } else {
        botTopBar
          .frame(height: 48)
          .background(alignment: .top) {
            if !headerCollapsed {
              MaisTopBarFade(color: MaisTheme.canvas, height: 68)
            }
          }
          .scaleEffect(collapsesHeader && headerCollapsed && !reduceMotion ? 0.5 : 1)
          .offset(y: collapsesHeader && headerCollapsed && !reduceMotion ? -44 : 0)
          .opacity(collapsesHeader && headerCollapsed ? 0 : 1)
          .animation(reduceMotion ? nil : .smooth(duration: 0.42), value: headerCollapsed)
          .allowsHitTesting(false)
          .accessibilityHidden(collapsesHeader && headerCollapsed)
      }
    }
    .background {
      MaisTheme.canvas.ignoresSafeArea()
      if nodeSession != nil {
        PopGestureEnabler()
      }
    }
    .navigationTitle(title)
    .navigationBarTitleDisplayMode(.inline)
    .toolbar(.hidden, for: .navigationBar)
    .toolbar(.hidden, for: .tabBar)
    .task(id: nodeSession?.id) {
      guard let session = nodeSession else { return }
      do {
        let access = try await NodeClient(client: client).sessionAccess(
          serverId: session.serverId,
          sessionId: session.sessionId
        )
        try Task.checkCancellation()
        isJoinedMaisBot = access.isJoined
      } catch {
        if (error as? HubFailure)?.status == 401 { expire() }
      }
    }
    .task(id: actionNotice?.id) {
      guard let notice = actionNotice, !notice.isError else { return }
      try? await Task.sleep(for: .milliseconds(2500))
      if !Task.isCancelled && actionNotice?.id == notice.id {
        actionNotice = nil
      }
    }
    .onChange(of: active) { isActive in
      if !isActive { composerFocused = false }
    }
    .onChange(of: isSelected) { isSelected in
      if isSelected { headerCollapsed = false }
    }
    .task(id: active ? chat.retryID : nil) {
      if active { await chat.follow() }
    }
    .onDisappear {
      scrollSettleTask?.cancel()
      scrollSettleTask = nil
    }
  }

  private func nodeTopBar(for session: NodeSession) -> some View {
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
      .accessibilityLabel("返回")

      VStack(spacing: 2) {
        Text(title)
          .font(.system(size: 16, weight: .semibold))
          .foregroundStyle(MaisTheme.ink)
          .lineLimit(1)
        HStack(spacing: 5) {
          if chat.connected && chat.running {
            MaisDotMatrix(size: 10, color: MaisTheme.cyan, active: active && isSelected)
            Text("生成中")
              .foregroundStyle(MaisTheme.cyan)
          } else {
            Circle()
              .fill(connectionColor)
              .frame(width: 5, height: 5)
            Text(nodeInfo.map { "\($0.displayName) · \(connectionTitle)" } ?? connectionTitle)
              .foregroundStyle(MaisTheme.ink2)
          }
        }
        .font(.system(size: 11.5, weight: .medium))
        .lineLimit(1)
      }
      .frame(maxWidth: .infinity)
      .accessibilityElement(children: .combine)

      sessionActionMenu(for: session)
    }
    .padding(.horizontal, 16)
    .frame(height: 50)
  }

  private var botTopBar: some View {
    HStack(spacing: 8) {
      MaisAgentMark(size: 26)
      VStack(alignment: .leading, spacing: 1) {
        Text(title)
          .font(.system(size: 15.5, weight: .semibold))
          .foregroundStyle(MaisTheme.ink)
          .lineLimit(1)
        HStack(spacing: 4.5) {
          if chat.connected && chat.running {
            MaisDotMatrix(size: 9, color: MaisTheme.cyan, active: active && isSelected)
          } else {
            Circle().fill(connectionColor).frame(width: 5, height: 5)
          }
          Text(connectionTitle)
            .font(.system(size: 11, weight: .medium))
            .foregroundStyle(chat.connected && chat.running ? MaisTheme.cyan : MaisTheme.ink2)
        }
      }
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 6)
    .accessibilityElement(children: .combine)
  }

  private func noticeBanner(
    text: String,
    isError: Bool,
    actionTitle: String? = nil,
    dismissAction: (() -> Void)? = nil,
    action: (() -> Void)? = nil
  ) -> some View {
    HStack(alignment: .center, spacing: 8) {
      Image(systemName: isError ? "exclamationmark.circle.fill" : "checkmark.circle.fill")
        .font(.system(size: 13.5))
        .foregroundStyle(isError ? MaisTheme.error : MaisTheme.green)
      Text(text)
        .font(.system(size: 13))
        .foregroundStyle(isError ? MaisTheme.error : MaisTheme.ink)
        .lineLimit(2)
      Spacer(minLength: 4)
      if let actionTitle, let action {
        Button(actionTitle, action: action)
          .buttonStyle(MaisButtonStyle(kind: .tintedPrimary, size: .small, pill: true))
      }
      if let dismissAction {
        Button(action: dismissAction) {
          Image(systemName: "xmark")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(MaisTheme.ink3)
            .padding(5)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("关闭提示")
      }
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 9)
    .maisCard(radius: 14)
  }

  private func sessionActionMenu(for session: NodeSession) -> some View {
    Menu {
      Button {
        Task { await toggleMembership(for: session) }
      } label: {
        Label(
          isJoinedMaisBot ? "从 Mais Bot 移除" : "加入到 Mais Bot",
          systemImage: isJoinedMaisBot ? "minus.circle" : "plus.circle"
        )
      }
      .disabled(menuActionBusy)

      if isInRecentList {
        Button(role: .destructive) {
          Task { await removeFromRecent(session) }
        } label: {
          Label("从最近移除", systemImage: "xmark.circle")
        }
        .disabled(menuActionBusy)
      }
    } label: {
      MaisGlassCircle(size: 36) {
        if menuActionBusy {
          ProgressView().controlSize(.small).tint(MaisTheme.lavender)
        } else {
          Image(systemName: "line.3.horizontal")
            .font(.system(size: 15, weight: .medium))
            .foregroundStyle(MaisTheme.ink)
        }
      }
    }
    .accessibilityLabel("更多操作")
    .disabled(menuActionBusy)
  }

  private func showActionNotice(_ text: String, isError: Bool = false) {
    actionNotice = ActionNotice(text: text, isError: isError)
  }

  private func toggleMembership(for session: NodeSession) async {
    guard !menuActionBusy else { return }
    menuActionBusy = true
    defer { menuActionBusy = false }
    let targetJoined = !isJoinedMaisBot
    do {
      let access = try await NodeClient(client: client).setSessionMembership(
        serverId: session.serverId,
        sessionId: session.sessionId,
        joined: targetJoined
      )
      isJoinedMaisBot = access.isJoined
      onMembershipChanged?(access.isJoined)
      showActionNotice(access.isJoined ? "已加入到 Mais Bot" : "已从 Mais Bot 移除")
    } catch {
      if (error as? HubFailure)?.status == 401 {
        expire()
      } else {
        showActionNotice(error.localizedDescription, isError: true)
      }
    }
  }

  private func removeFromRecent(_ session: NodeSession) async {
    guard !menuActionBusy else { return }
    menuActionBusy = true
    defer { menuActionBusy = false }
    do {
      _ = try await NodeClient(client: client).removeRecentBot(
        serverId: session.serverId,
        sessionId: session.sessionId
      )
      isInRecentList = false
      onRemovedFromRecent?()
      showActionNotice("已从最近移除")
    } catch {
      if (error as? HubFailure)?.status == 401 {
        expire()
      } else {
        showActionNotice(error.localizedDescription, isError: true)
      }
    }
  }

  private var timeline: some View {
    let messages = chat.visibleMessages
    let thinkingLabel = chat.thinkingLabel
    let isEmpty = messages.isEmpty && chat.transient == nil && chat.approval == nil && chat.question == nil
    let scrollUpdate = ScrollUpdate(messageCount: messages.count,
                                    lastRowID: messages.last?.rowID,
                                    lastMessageLength: messages.last?.text.count,
                                    streamingLength: chat.transient?.text.count,
                                    thinking: thinkingLabel != nil,
                                    hasApproval: chat.approval != nil,
                                    hasQuestion: chat.question != nil)
    return ScrollViewReader { proxy in
      trackTimelineScroll(ScrollView {
        VStack(alignment: .leading, spacing: 0) {
          VStack(alignment: .leading, spacing: 20) {
            if chat.earliest != nil {
              Button {
                let anchor = chat.messages.first?.rowID
                Task {
                  await chat.loadOlder()
                  if let anchor {
                    followsLatest = false
                    proxy.scrollTo(anchor, anchor: .top)
                  }
                }
              } label: {
                if chat.loadingOlder {
                  ProgressView().controlSize(.small).tint(MaisTheme.lavender)
                    .padding(.horizontal, 14).padding(.vertical, 7)
                } else {
                  Label("加载更早消息", systemImage: "chevron.up")
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(MaisTheme.ink2)
                    .padding(.horizontal, 13)
                    .padding(.vertical, 7)
                }
              }
              .maisSolidCapsule(fill: MaisTheme.subtle)
              .frame(maxWidth: .infinity)
              .disabled(chat.loadingOlder)
            }
            if isEmpty && chat.connected {
              VStack(spacing: 14) {
                MaisAgentMark(size: 52)
                Text("发送一条消息开始对话")
                  .font(.system(size: 14.5))
                  .foregroundStyle(MaisTheme.ink3)
              }
              .frame(maxWidth: .infinity)
              .padding(.vertical, 56)
            }
            ForEach(messages, id: \.rowID) { message in
              MessageBubble(message: message, unconfirmed: chat.isUnconfirmed(message.id), loadImage: chat.decodedImage)
                .equatable()
            }
            if let message = chat.transient {
              MessageBubble(message: message, streaming: true, loadImage: chat.decodedImage)
                .equatable()
            }
            if let label = thinkingLabel {
              MaisThinkingRow(label: label, active: active && isSelected)
            }
            if let approval = chat.approval {
              approvalCard(approval)
            }
            if let question = chat.question {
              QuestionCard(question: question, disabled: chat.responding || !chat.connected || !chat.canAnswerQuestion) { answers in
                Task { await chat.answer(question, answers: answers) }
              }
              .id(question.id)
            }
          }
          Color.clear.frame(height: 14).id("chat-bottom")
            .onAppear {
              if #unavailable(iOS 18) {
                followsLatest = true
                isNearBottom = true
              }
            }
            .onDisappear {
              if #unavailable(iOS 18) {
                followsLatest = false
                isNearBottom = false
              }
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 12)
      })
      .defaultScrollAnchorIfAvailable()
      .scrollDismissesKeyboard(.interactively)
      .contentShape(Rectangle())
      .simultaneousGesture(TapGesture().onEnded { _ in composerFocused = false })
      .refreshable { chat.retry() }
      .onChange(of: scrollUpdate) { _ in
        guard followsLatest && !timelineIsScrolling else { return }
        proxy.scrollTo("chat-bottom", anchor: .bottom)
        scrollSettleTask?.cancel()
        scrollSettleTask = Task { @MainActor in
          await Task.yield()
          if !Task.isCancelled && followsLatest && !timelineIsScrolling {
            proxy.scrollTo("chat-bottom", anchor: .bottom)
          }
        }
      }
      .overlay {
        if isEmpty && !chat.connected && chat.notice == nil {
          VStack(spacing: 12) {
            MaisDotMatrix(size: 18, color: MaisTheme.lavender, active: active && isSelected)
            Text("正在加载对话…")
              .font(.system(size: 13.5))
              .foregroundStyle(MaisTheme.ink3)
          }
          .allowsHitTesting(false)
        }
      }
      .overlay(alignment: .bottom) {
        if !isEmpty && !isNearBottom && !timelineIsScrolling {
          Button {
            followsLatest = true
            withAnimation(reduceMotion ? nil : .easeOut(duration: 0.24)) {
              proxy.scrollTo("chat-bottom", anchor: .bottom)
            }
          } label: {
            MaisGlassCircle(size: 38) {
              if thinkingLabel != nil {
                MaisDotMatrix(size: 12, color: MaisTheme.lavender, active: active && isSelected)
              } else {
                Image(systemName: "arrow.down")
                  .font(.system(size: 15, weight: .semibold))
                  .foregroundStyle(MaisTheme.ink)
              }
            }
          }
          .buttonStyle(.plain)
          .accessibilityLabel("跳到最新消息")
          .accessibilityValue(thinkingLabel ?? "")
          .padding(.bottom, 10)
        }
      }
    }
  }

  @ViewBuilder
  private func trackTimelineScroll<Content: View>(_ content: Content) -> some View {
    if #available(iOS 18, *) {
      content
        .onScrollGeometryChange(for: Bool.self, of: isAtLatestMessages) { _, isNear in
          isNearBottom = isNear
        }
        .onScrollPhaseChange { previous, phase, context in
          let geometry = context.geometry
          if phase == .idle && previous != .animating {
            followsLatest = isAtLatestMessages(geometry)
          }
          timelineIsScrolling = phase != .idle
          guard collapsesHeader, !headerCollapsed, phase == .interacting,
                geometry.contentSize.height > geometry.visibleRect.height else { return }
          headerCollapsed = true
        }
    } else {
      content
    }
  }

  @available(iOS 18, *)
  private func isAtLatestMessages(_ geometry: ScrollGeometry) -> Bool {
    geometry.visibleRect.maxY >= geometry.contentSize.height + geometry.contentInsets.bottom - 24
  }

  private func approvalCard(_ approval: Approval) -> some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 8) {
        Image(systemName: "lock.shield")
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(MaisTheme.lavender)
        Text("权限审批")
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(MaisTheme.ink)
        Spacer()
        MaisPill(title: "需要确认", color: MaisTheme.amber, tint: MaisTheme.amberTint)
      }

      Text(approval.toolName)
        .font(.system(size: 13.5, design: .monospaced))
        .foregroundStyle(MaisTheme.ink)
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(MaisTheme.codeBlock, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay {
          RoundedRectangle(cornerRadius: 10, style: .continuous)
            .strokeBorder(MaisTheme.line, lineWidth: 0.5)
        }

      if let reason = approval.reason, !reason.isEmpty {
        Text(reason)
          .font(.system(size: 14))
          .foregroundStyle(MaisTheme.ink2)
          .lineSpacing(2)
      }

      MaisHairline()

      VStack(spacing: 8) {
        Button {
          Task { await chat.answer(approval, allow: true) }
        } label: {
          Label("仅允许一次", systemImage: "checkmark")
        }
        .buttonStyle(MaisButtonStyle(kind: .tintedPrimary, size: .card, fill: true))

        Button(role: .destructive) {
          Task { await chat.answer(approval, allow: false) }
        } label: {
          Label("拒绝", systemImage: "xmark")
        }
        .buttonStyle(MaisButtonStyle(kind: .destructive, size: .card, fill: true))
      }
      .disabled(chat.responding || !chat.connected)
    }
    .padding(16)
    .frame(maxWidth: .infinity, alignment: .leading)
    .maisCard(radius: 18)
  }
}

struct PopGestureEnabler: UIViewControllerRepresentable {
  func makeCoordinator() -> Coordinator { Coordinator() }

  func makeUIViewController(context: Context) -> Controller {
    let vc = Controller()
    vc.coordinator = context.coordinator
    return vc
  }

  func updateUIViewController(_ uiViewController: Controller, context: Context) {
    uiViewController.coordinator = context.coordinator
    uiViewController.attachIfNeeded()
  }

  static func dismantleUIViewController(_ uiViewController: Controller, coordinator: Coordinator) {
    coordinator.restore()
  }

  final class Coordinator: NSObject, UIGestureRecognizerDelegate {
    weak var navigationController: UINavigationController?
    private weak var originalDelegate: UIGestureRecognizerDelegate?
    private var attached = false

    func attach(to navigationController: UINavigationController?) {
      guard let nav = navigationController, let gesture = nav.interactivePopGestureRecognizer else { return }
      if self.navigationController === nav && attached {
        gesture.isEnabled = true
        return
      }
      self.navigationController = nav
      originalDelegate = gesture.delegate
      gesture.delegate = self
      gesture.isEnabled = true
      attached = true
    }

    func restore() {
      guard attached, let gesture = navigationController?.interactivePopGestureRecognizer else { return }
      if gesture.delegate === self {
        gesture.delegate = originalDelegate
      }
      attached = false
    }

    func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
      guard let nav = navigationController else { return false }
      return nav.viewControllers.count > 1
    }
  }

  final class Controller: UIViewController {
    weak var coordinator: Coordinator?

    override func viewWillAppear(_ animated: Bool) {
      super.viewWillAppear(animated)
      attachIfNeeded()
    }

    override func viewDidAppear(_ animated: Bool) {
      super.viewDidAppear(animated)
      attachIfNeeded()
    }

    func attachIfNeeded() {
      coordinator?.attach(to: navigationController)
    }
  }
}

private struct ChatComposer: View {
  let canSend: Bool
  let canStop: Bool
  let running: Bool
  let stopping: Bool
  let sending: Bool
  let supportsNonTextFiles: Bool
  let contextLabel: String
  let statusTitle: String
  let statusColor: Color
  let focused: FocusState<Bool>.Binding
  let onSend: (String, [DraftAttachment]) async -> Bool
  let onStop: () async -> Void

  @State private var draft = ""
  @State private var draftAttachments: [DraftAttachment] = []
  @State private var photoPickerVisible = false
  @State private var filePickerVisible = false
  @State private var selectedPhoto: PhotosPickerItem?
  @State private var importingPhoto = false
  @State private var attachmentError: String?

  private var hasDraft: Bool {
    !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !draftAttachments.isEmpty
  }

  var body: some View {
    let showsStop = canStop || running || stopping
    let folded = focused.wrappedValue
    let outerShape = RoundedRectangle(cornerRadius: 26, style: .continuous)
    let innerShape = RoundedRectangle(cornerRadius: 21, style: .continuous)

    VStack(alignment: .leading, spacing: 6) {
      if let attachmentError {
        Text(attachmentError)
          .font(.system(size: 12.5))
          .foregroundStyle(MaisTheme.error)
          .padding(.horizontal, 12)
      }

      VStack(spacing: 0) {
        // Inner lifted editor card (Kettu ComposerTray silhouette)
        VStack(alignment: .leading, spacing: 6) {
          if !draftAttachments.isEmpty {
            ScrollView(.horizontal, showsIndicators: false) {
              HStack(spacing: 8) {
                ForEach(draftAttachments) { attachment in
                  HStack(spacing: 6) {
                    if let preview = attachment.thumbnail {
                      Image(uiImage: preview).resizable().scaledToFill()
                        .frame(width: 24, height: 24).clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                    } else {
                      Image(systemName: "doc")
                        .font(.system(size: 12))
                        .foregroundStyle(MaisTheme.lavender)
                    }
                    Text(attachment.name)
                      .font(.system(size: 12))
                      .foregroundStyle(MaisTheme.ink)
                      .lineLimit(1)
                      .frame(maxWidth: 130)
                    Button {
                      draftAttachments.removeAll { $0.id == attachment.id }
                      attachmentError = nil
                    } label: {
                      Image(systemName: "xmark.circle.fill")
                        .font(.system(size: 13))
                        .foregroundStyle(MaisTheme.ink3)
                        .padding(3)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("移除\(attachment.name)")
                    .disabled(sending)
                  }
                  .padding(.horizontal, 8)
                  .padding(.vertical, 5)
                  .background(MaisTheme.subtle, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                }
              }
              .padding(.horizontal, 4)
            }
          }

          TextField("输入消息…", text: $draft, prompt: Text("输入消息…").foregroundColor(MaisTheme.ink3), axis: .vertical)
            .focused(focused)
            .font(.system(size: 15.5))
            .foregroundStyle(MaisTheme.ink)
            .lineLimit(1...5)
            .padding(.horizontal, 6)
            .padding(.top, 4)
            .frame(minHeight: 34, alignment: .top)

          HStack(spacing: 8) {
            Menu {
              Button("照片图库", systemImage: "photo") {
                focused.wrappedValue = false
                photoPickerVisible = true
              }
              Button("浏览文件", systemImage: "folder") {
                focused.wrappedValue = false
                filePickerVisible = true
              }
            } label: {
              Group {
                if importingPhoto {
                  ProgressView().controlSize(.small).tint(MaisTheme.lavender)
                } else {
                  Image(systemName: "plus")
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(MaisTheme.ink2)
                }
              }
              .frame(width: 34, height: 34)
              .background(MaisTheme.subtle, in: Circle())
              .overlay {
                Circle().strokeBorder(MaisTheme.line, lineWidth: 0.5)
              }
              .contentShape(Circle())
            }
            .accessibilityLabel("添加图片或文件")
            .disabled(sending || importingPhoto)

            Spacer(minLength: 8)

            let sendEnabled = !showsStop && canSend && hasDraft && !importingPhoto
            Button {
              attachmentError = nil
              if showsStop {
                Task { await onStop() }
              } else {
                let textToSend = draft
                let attachmentsToSend = draftAttachments
                guard canSend, hasDraft else { return }
                draft = ""
                draftAttachments = []
                Task {
                  let accepted = await onSend(textToSend, attachmentsToSend)
                  if !accepted {
                    draft = draft.isEmpty ? textToSend : textToSend + "\n" + draft
                    draftAttachments = attachmentsToSend + draftAttachments
                  }
                }
              }
            } label: {
              Image(systemName: showsStop ? (stopping ? "hourglass" : "stop.fill") : "arrow.up")
                .font(.system(size: 15, weight: .bold))
                .foregroundStyle(showsStop ? MaisTheme.error : (sendEnabled ? .white : MaisTheme.ink3))
                .frame(width: 34, height: 34)
                .background {
                  if showsStop {
                    Circle().fill(MaisTheme.errorTint)
                      .overlay { Circle().strokeBorder(MaisTheme.error.opacity(0.28), lineWidth: 0.5) }
                  } else if sendEnabled {
                    Circle().fill(MaisTheme.glass)
                  } else {
                    Circle().fill(MaisTheme.subtle)
                  }
                }
                .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(showsStop ? (stopping ? "正在停止" : "停止生成") : "发送")
            .disabled(showsStop ? !canStop : !sendEnabled)
          }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 9)
        .background {
          innerShape.fill(MaisTheme.composerCard)
            .shadow(color: Color.black.opacity(0.2), radius: 6, y: 2)
        }
        .overlay {
          innerShape.strokeBorder(MaisTheme.line, lineWidth: 0.5).allowsHitTesting(false)
        }
        .padding([.horizontal, .top], 5)

        if !folded {
          HStack(spacing: 6) {
            Circle()
              .fill(statusColor)
              .frame(width: 5, height: 5)
            Text(contextLabel)
              .font(.system(size: 12, weight: .medium))
              .foregroundStyle(MaisTheme.ink2)
              .lineLimit(1)
            Text("·")
              .foregroundStyle(MaisTheme.ink3)
            Text(statusTitle)
              .font(.system(size: 12))
              .foregroundStyle(MaisTheme.ink3)
            Spacer(minLength: 0)
          }
          .padding(.horizontal, 16)
          .frame(height: 30)
          .transition(.opacity)
        }
      }
      .padding(.bottom, folded ? 5 : 0)
      .background(MaisTheme.tray, in: outerShape)
      .overlay {
        outerShape.strokeBorder(MaisTheme.lineStrong, lineWidth: 0.5).allowsHitTesting(false)
      }
      .animation(.easeOut(duration: 0.18), value: folded)
    }
    .padding(.horizontal, 10)
    .padding(.top, 4)
    .padding(.bottom, 6)
    .photosPicker(isPresented: $photoPickerVisible, selection: $selectedPhoto, matching: .images)
    .onChange(of: selectedPhoto) { item in
      guard let item else { return }
      importingPhoto = true
      Task { await importPhoto(item) }
    }
    .fileImporter(isPresented: $filePickerVisible, allowedContentTypes: [.data], onCompletion: importFile)
  }

  private func validateAndAppend(_ attachment: DraftAttachment) throws {
    let size = draftAttachments.reduce(attachment.data.count) { $0 + $1.data.count }
    guard size <= DraftAttachment.maxBytes else {
      throw HubFailure(status: 413, code: "attachment_too_large", message: "单条消息的附件总大小不能超过 5 MB。")
    }
    if !supportsNonTextFiles, !attachment.isImage, String(data: attachment.data, encoding: .utf8) == nil {
      throw HubFailure(status: 400, code: "unsupported_file", message: "这个节点支持图片和 UTF-8 文本文件。")
    }
    draftAttachments.append(attachment)
  }

  private func importPhoto(_ item: PhotosPickerItem) async {
    defer {
      importingPhoto = false
      selectedPhoto = nil
    }
    do {
      guard let data = try await item.loadTransferable(type: Data.self) else {
        attachmentError = "无法读取这张照片。"
        return
      }
      let prepared = await Task.detached(priority: .userInitiated) { () -> (Data, UIImage?)? in
        guard let image = HubClient.decodeThumbnail(from: data, maxPixelSize: 1_600),
              let jpeg = image.jpegData(compressionQuality: 0.82) else {
          return nil
        }
        let thumb = HubClient.decodeThumbnail(from: jpeg, maxPixelSize: 75)
        return (jpeg, thumb)
      }.value
      guard let (jpeg, thumb) = prepared else {
        attachmentError = "无法读取这张照片。"
        return
      }
      try validateAndAppend(DraftAttachment(name: "照片.jpg", mimeType: "image/jpeg", data: jpeg, thumbnail: thumb))
      attachmentError = nil
    } catch {
      attachmentError = error.localizedDescription
    }
  }

  private func importFile(_ selection: Result<URL, Error>) {
    let url: URL
    do {
      url = try selection.get()
    } catch {
      attachmentError = error.localizedDescription
      return
    }
    Task {
      do {
        let prepared = try await Task.detached(priority: .userInitiated) { () -> DraftAttachment in
          let accessing = url.startAccessingSecurityScopedResource()
          defer { if accessing { url.stopAccessingSecurityScopedResource() } }
          let info = try url.resourceValues(forKeys: [.fileSizeKey, .contentTypeKey])
          guard (info.fileSize ?? 0) <= DraftAttachment.maxBytes else {
            throw HubFailure(status: 413, code: "attachment_too_large", message: "单条消息的附件总大小不能超过 5 MB。")
          }
          let data = try Data(contentsOf: url)
          let mimeType = info.contentType?.preferredMIMEType ?? "application/octet-stream"
          let isImage = DraftAttachment.imageTypes.contains(mimeType)
          let thumb = isImage ? HubClient.decodeThumbnail(from: data, maxPixelSize: 75) : nil
          return DraftAttachment(name: url.lastPathComponent, mimeType: mimeType, data: data, thumbnail: thumb)
        }.value
        try validateAndAppend(prepared)
        attachmentError = nil
      } catch {
        attachmentError = error.localizedDescription
      }
    }
  }
}

private struct MessageBubble: View, Equatable {
  let message: ChatMessage
  var streaming = false
  var unconfirmed = false
  let loadImage: (MessageAttachment, Int) async throws -> UIImage
  @State private var copied = false

  static func == (lhs: MessageBubble, rhs: MessageBubble) -> Bool {
    lhs.message == rhs.message && lhs.streaming == rhs.streaming && lhs.unconfirmed == rhs.unconfirmed
  }

  var body: some View {
    let own = message.role == "user"
    if own {
      userBubble
    } else {
      assistantEntry
    }
  }

  private var userBubble: some View {
    let shape = RoundedRectangle(cornerRadius: 20, style: .continuous)
    return HStack(spacing: 0) {
      Spacer(minLength: 52)
      VStack(alignment: .trailing, spacing: 5) {
        VStack(alignment: .leading, spacing: 8) {
          attachmentViews
          if !message.text.isEmpty {
            Text(message.text)
              .font(.system(size: 15.5))
              .lineSpacing(3)
              .foregroundStyle(MaisTheme.ink)
              .textSelection(.enabled)
          }
        }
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

        if !streaming && (unconfirmed || message.time != nil) {
          HStack(spacing: 8) {
            if unconfirmed {
              Text("发送未确认").foregroundStyle(MaisTheme.error)
            }
            if let time = message.time {
              Text(Date(timeIntervalSince1970: time / 1_000), style: .time).monospacedDigit()
            }
          }
          .font(.system(size: 11.5))
          .foregroundStyle(MaisTheme.ink3)
          .padding(.horizontal, 4)
        }
      }
    }
  }

  /// Kettu editorial full-width assistant reply directly on canvas (no outer box).
  private var assistantEntry: some View {
    VStack(alignment: .leading, spacing: 10) {
      attachmentViews
      if !message.text.isEmpty {
        MaisMarkdownBlocks(text: message.text)
      }
      if !streaming {
        turnFooter
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .contextMenu {
      if !message.text.isEmpty {
        Button {
          copyText()
        } label: {
          Label("复制消息", systemImage: "doc.on.doc")
        }
      }
    }
  }

  private var turnFooter: some View {
    HStack(spacing: 12) {
      if !message.text.isEmpty {
        Button {
          copyText()
        } label: {
          HStack(spacing: 4) {
            Image(systemName: copied ? "checkmark" : "doc.on.doc")
              .font(.system(size: 11.5, weight: .medium))
            if copied {
              Text("已复制").font(.system(size: 11.5, weight: .medium))
            }
          }
          .foregroundStyle(copied ? MaisTheme.green : MaisTheme.ink3)
          .padding(.vertical, 3)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("复制消息")
      }
      if let time = message.time {
        Text(Date(timeIntervalSince1970: time / 1_000), style: .time)
          .font(.system(size: 11.5).monospacedDigit())
          .foregroundStyle(MaisTheme.ink3)
      }
    }
    .padding(.top, 1)
  }

  private func copyText() {
    UIPasteboard.general.string = message.text
    copied = true
    Task { @MainActor in
      try? await Task.sleep(for: .milliseconds(1600))
      copied = false
    }
  }

  @ViewBuilder
  private var attachmentViews: some View {
    if let attachments = message.attachments, !attachments.isEmpty {
      ForEach(Array(attachments.enumerated()), id: \.offset) { _, attachment in
        if attachment.isImage {
          MessageImage(attachment: attachment, loadImage: loadImage)
        } else {
          HStack(spacing: 6) {
            Image(systemName: "doc")
              .font(.system(size: 12.5))
              .foregroundStyle(MaisTheme.lavender)
            Text(attachment.name)
              .font(.system(size: 12.5, weight: .medium))
              .foregroundStyle(MaisTheme.ink2)
              .lineLimit(2)
          }
          .padding(.horizontal, 10)
          .padding(.vertical, 7)
          .background(MaisTheme.subtle, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        }
      }
    }
  }
}

struct MaisMarkdownBlocks: View {
  let text: String
  var fontSize: CGFloat = 15.5
  var lineSpacing: CGFloat = 4
  var foregroundColor: Color = MaisTheme.ink

  var body: some View {
    ForEach(Array(MarkdownBlockCache.blocks(for: text).enumerated()), id: \.offset) { _, block in
      if block.code {
        CodeBlockView(code: block.text, language: block.language)
      } else if let attributed = block.attributed {
        Text(attributed)
          .font(.system(size: fontSize))
          .lineSpacing(lineSpacing)
          .foregroundStyle(foregroundColor)
          .textSelection(.enabled)
      } else {
        Text(block.text)
          .font(.system(size: fontSize))
          .lineSpacing(lineSpacing)
          .foregroundStyle(foregroundColor)
          .textSelection(.enabled)
      }
    }
  }
}

struct CodeBlockView: View {
  let code: String
  let language: String?
  @State private var copied = false

  var body: some View {
    let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 8) {
        Text(language ?? "代码")
          .font(.system(size: 11.5, weight: .medium, design: .monospaced))
          .foregroundStyle(MaisTheme.ink3)
          .lineLimit(1)
        Spacer()
        Button {
          UIPasteboard.general.string = code
          copied = true
          Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(1600))
            copied = false
          }
        } label: {
          HStack(spacing: 4) {
            Image(systemName: copied ? "checkmark" : "doc.on.doc")
              .font(.system(size: 11, weight: .medium))
            Text(copied ? "已复制" : "复制")
              .font(.system(size: 11.5, weight: .medium))
          }
          .foregroundStyle(copied ? MaisTheme.green : MaisTheme.ink2)
          .padding(.horizontal, 6)
          .padding(.vertical, 2)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("复制代码")
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 7)

      MaisHairline()

      ScrollView(.horizontal, showsIndicators: false) {
        Text(code)
          .font(.system(size: 13, design: .monospaced))
          .foregroundStyle(MaisTheme.ink)
          .textSelection(.enabled)
          .padding(12)
      }
    }
    .background(MaisTheme.codeBlock, in: shape)
    .overlay {
      shape.strokeBorder(MaisTheme.line, lineWidth: 0.5).allowsHitTesting(false)
    }
  }
}

private struct MessageImage: View {
  let attachment: MessageAttachment
  let loadImage: (MessageAttachment, Int) async throws -> UIImage
  @Environment(\.displayScale) private var displayScale
  @State private var image: UIImage?
  @State private var failed = false

  var body: some View {
    ZStack {
      if let image {
        Image(uiImage: image)
          .resizable()
          .scaledToFit()
          .accessibilityLabel(attachment.name)
      } else if failed {
        Label("图片未能加载", systemImage: "photo")
          .font(.caption)
          .foregroundStyle(MaisTheme.ink2)
      } else {
        VStack(spacing: 8) {
          ProgressView().tint(MaisTheme.lavender)
          Text("正在加载图片…")
            .font(.caption)
            .foregroundStyle(MaisTheme.ink3)
        }
        .accessibilityElement(children: .combine)
      }
    }
    .frame(width: 232, height: 184)
    .background(MaisTheme.subtle.opacity(0.6))
    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
    .overlay {
      RoundedRectangle(cornerRadius: 12, style: .continuous)
        .strokeBorder(MaisTheme.line, lineWidth: 0.5)
        .allowsHitTesting(false)
    }
    .task(id: attachment.imageKey) {
      failed = false
      let maxPixelSize = Int(ceil(232 * max(displayScale, 2)))
      do {
        let decoded = try await loadImage(attachment, maxPixelSize)
        try Task.checkCancellation()
        image = decoded
      } catch {
        if !Task.isCancelled { failed = true }
      }
    }
  }
}

private struct MaisThinkingRow: View {
  let label: String
  var active = true
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var startDate = Date()
  @State private var isVisible = false

  var body: some View {
    TimelineView(.periodic(from: startDate, by: 1.0)) { context in
      let seconds = max(0, Int(context.date.timeIntervalSince(startDate)))
      HStack(spacing: 9) {
        MaisDotMatrix(size: 13, color: MaisTheme.lavender, active: active && isVisible)
        Text(label)
          .font(.system(size: 13.5, weight: .medium))
          .foregroundStyle(MaisTheme.ink2)
        if seconds >= 1 && !reduceMotion {
          Text("· \(seconds)s")
            .font(.system(size: 12.5).monospacedDigit())
            .foregroundStyle(MaisTheme.ink3)
        }
      }
    }
    .padding(.vertical, 4)
    .onAppear {
      startDate = Date()
      isVisible = true
    }
    .onDisappear { isVisible = false }
    .accessibilityElement(children: .combine)
  }
}

struct QuestionCard: View {
  let question: Question
  let disabled: Bool
  let submit: ([Question.Answer]) -> Void
  @State private var selections: [String: Set<String>] = [:]
  @State private var custom: [String: String] = [:]

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack(spacing: 8) {
        Image(systemName: "questionmark.bubble")
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(MaisTheme.lavender)
        Text("等待回答")
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(MaisTheme.ink)
        Spacer()
        MaisPill(title: "需要选择", color: MaisTheme.lavender, tint: MaisTheme.accentTint)
      }

      ForEach(question.questions) { item in
        VStack(alignment: .leading, spacing: 8) {
          Text(item.question)
            .font(.system(size: 15, weight: .semibold))
            .foregroundStyle(MaisTheme.ink)
          if let detail = item.detail, !detail.isEmpty {
            Text(detail)
              .font(.system(size: 13))
              .foregroundStyle(MaisTheme.ink2)
          }

          VStack(spacing: 4) {
            ForEach(item.options ?? [], id: \.label) { option in
              let selected = selections[item.id]?.contains(option.label) == true
              let multi = item.multiSelect == true
              Button {
                if multi {
                  if selected { selections[item.id]?.remove(option.label) }
                  else { selections[item.id, default: []].insert(option.label) }
                } else {
                  selections[item.id] = selected ? [] : [option.label]
                }
              } label: {
                HStack(alignment: .top, spacing: 10) {
                  choiceMark(multi: multi, selected: selected)
                    .padding(.top, 2)
                  VStack(alignment: .leading, spacing: 2) {
                    Text(option.label)
                      .font(.system(size: 14.5, weight: selected ? .medium : .regular))
                      .foregroundStyle(MaisTheme.ink)
                    if let description = option.description, !description.isEmpty {
                      Text(description)
                        .font(.system(size: 12.5))
                        .foregroundStyle(MaisTheme.ink2)
                    }
                  }
                  Spacer(minLength: 0)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 9)
                .background(
                  selected ? MaisTheme.accentTint : Color.clear,
                  in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                )
                .contentShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
              }
              .buttonStyle(.plain)
              .accessibilityAddTraits(selected ? [.isSelected] : [])
            }
          }

          TextField(
            "自填答案",
            text: Binding(get: { custom[item.id] ?? "" }, set: { custom[item.id] = $0 }),
            prompt: Text("自填答案").foregroundColor(MaisTheme.ink3)
          )
          .font(.system(size: 14))
          .foregroundStyle(MaisTheme.ink)
          .padding(.horizontal, 12)
          .padding(.vertical, 10)
          .background(MaisTheme.codeBlock.opacity(0.6), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
          .overlay {
            RoundedRectangle(cornerRadius: 10, style: .continuous)
              .strokeBorder(MaisTheme.lineStrong, style: StrokeStyle(lineWidth: 0.75, dash: [4, 3]))
              .allowsHitTesting(false)
          }
        }
      }

      MaisHairline()

      Button {
        submit(answers)
      } label: {
        Text("提交回答")
      }
      .buttonStyle(MaisButtonStyle(kind: .primary, size: .card, fill: true))
      .disabled(!answers.contains { !$0.selected.isEmpty || !$0.custom.isEmpty })
    }
    .disabled(disabled)
    .padding(16)
    .frame(maxWidth: .infinity, alignment: .leading)
    .maisCard(radius: 18)
  }

  @ViewBuilder
  private func choiceMark(multi: Bool, selected: Bool) -> some View {
    if multi {
      RoundedRectangle(cornerRadius: 5, style: .continuous)
        .fill(selected ? MaisTheme.accent : Color.clear)
        .frame(width: 18, height: 18)
        .overlay {
          RoundedRectangle(cornerRadius: 5, style: .continuous)
            .strokeBorder(selected ? MaisTheme.lavender.opacity(0.8) : MaisTheme.lineStrong, lineWidth: 1.5)
        }
        .overlay {
          if selected {
            Image(systemName: "checkmark")
              .font(.system(size: 10.5, weight: .bold))
              .foregroundStyle(.white)
          }
        }
    } else {
      Circle()
        .strokeBorder(selected ? MaisTheme.lavender : MaisTheme.lineStrong, lineWidth: selected ? 5.5 : 1.5)
        .frame(width: 18, height: 18)
    }
  }

  private var answers: [Question.Answer] {
    question.questions.map { item in
      Question.Answer(id: item.id,
        selected: (item.options ?? []).map(\.label).filter { selections[item.id]?.contains($0) == true },
        custom: (custom[item.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines))
    }
  }
}

private extension View {
  @ViewBuilder
  func defaultScrollAnchorIfAvailable() -> some View {
    if #available(iOS 18, *) {
      defaultScrollAnchor(.bottom, for: .initialOffset)
        .defaultScrollAnchor(.bottom, for: .alignment)
        .defaultScrollAnchor(.bottom, for: .sizeChanges)
    } else if #available(iOS 17, *) {
      defaultScrollAnchor(.bottom)
    } else { self }
  }
}
