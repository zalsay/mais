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
  private let nodeSession: NodeSession?
  private let onMembershipChanged: ((Bool) -> Void)?
  private let onRemovedFromRecent: (() -> Void)?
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
    if case .node(_, let session) = target {
      nodeSession = session
    } else {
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

  var body: some View {
    VStack(spacing: 0) {
      if collapsesHeader {
        Color.clear.frame(height: headerCollapsed ? 0 : 48)
          .accessibilityHidden(true)
      }
      if let notice = chat.notice {
        HStack(alignment: .firstTextBaseline) {
          Text(notice).font(.footnote)
          Spacer()
          if !chat.connected && !chat.connecting && !chat.unassigned {
            Button("重试", action: chat.retry).font(.footnote.weight(.semibold))
          }
        }
        .padding(12)
        .maisPanel()
        .padding(.horizontal, 16)
        .padding(.top, 8)
      }
      if let notice = actionNotice {
        HStack(alignment: .center, spacing: 8) {
          Text(notice.text)
            .font(.footnote)
            .foregroundStyle(notice.isError ? MaisTheme.error : MaisTheme.green)
          Spacer()
          Button {
            actionNotice = nil
          } label: {
            Image(systemName: "xmark")
              .font(.caption.weight(.semibold))
              .foregroundStyle(MaisTheme.muted)
              .padding(4)
          }
          .buttonStyle(.plain)
          .accessibilityLabel("关闭提示")
        }
        .padding(12)
        .maisPanel()
        .padding(.horizontal, 16)
        .padding(.top, 8)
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
      if collapsesHeader {
        chatHeader
          .frame(height: 48)
          .scaleEffect(headerCollapsed && !reduceMotion ? 0.45 : 1)
          .offset(y: headerCollapsed && !reduceMotion ? -46 : 0)
          .opacity(headerCollapsed ? 0 : 1)
          .animation(reduceMotion ? nil : .smooth(duration: 0.5), value: headerCollapsed)
          .allowsHitTesting(false)
          .accessibilityHidden(headerCollapsed)
      }
    }
    .background(MaisTheme.canvas)
    .navigationTitle(title)
    .navigationBarTitleDisplayMode(.inline)
    .maisNavigationBar()
    .toolbar(collapsesHeader ? .hidden : .visible, for: .navigationBar)
    .toolbar(.hidden, for: .tabBar)
    .toolbar {
      if !collapsesHeader {
        ToolbarItem(placement: .principal) {
          chatHeader
        }
        if let nodeSession {
          ToolbarItem(placement: .navigationBarTrailing) {
            sessionActionMenu(for: nodeSession)
          }
        }
      }
    }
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

  private var chatHeader: some View {
    HStack(spacing: 9) {
      MaisAgentMark(size: 32)
      VStack(alignment: .leading, spacing: 2) {
        Text(title)
          .font(.subheadline.weight(.semibold))
          .lineLimit(1)
        HStack(spacing: 5) {
          Circle().fill(connectionColor).frame(width: 5, height: 5)
          Text(connectionTitle).font(.caption2.weight(.medium))
        }
        .foregroundStyle(connectionColor)
      }
    }
    .accessibilityElement(children: .combine)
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
      Group {
        if menuActionBusy {
          ProgressView().tint(MaisTheme.lavender)
        } else {
          Image(systemName: "line.3.horizontal")
            .font(.system(size: 17, weight: .medium))
            .foregroundStyle(MaisTheme.ink)
        }
      }
      .frame(width: 34, height: 34)
      .contentShape(Rectangle())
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

  private var connectionTitle: String {
    if chat.connected { return chat.running ? "生成中" : "在线" }
    return chat.connecting ? "连接中" : "未连接"
  }

  private var connectionColor: Color {
    if chat.connected { return chat.running ? MaisTheme.cyan : MaisTheme.green }
    return MaisTheme.muted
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
          VStack(alignment: .leading, spacing: 19) {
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
                if chat.loadingOlder { ProgressView() }
                else { Label("加载更早消息", systemImage: "chevron.up").padding(.horizontal, 12).padding(.vertical, 7) }
              }
              .maisSolidCapsule()
              .frame(maxWidth: .infinity)
              .font(.footnote)
              .disabled(chat.loadingOlder)
            }
            if isEmpty && chat.connected {
              VStack(spacing: 12) {
                MaisAgentMark(size: 46)
                Text("发送一条消息开始对话")
                  .font(.callout)
                  .foregroundStyle(MaisTheme.muted)
              }
              .frame(maxWidth: .infinity)
              .padding(.vertical, 32)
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
              ThinkingPill(label: label, active: active && isSelected)
                .padding(.leading, 36)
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
          Color.clear.frame(height: 12).id("chat-bottom")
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
        .padding(.top, 18)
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
          ProgressView("正在加载对话…")
            .tint(MaisTheme.lavender)
            .foregroundStyle(MaisTheme.muted)
            .allowsHitTesting(false)
        }
      }
      .overlay(alignment: .bottom) {
        if !isEmpty && !isNearBottom && !timelineIsScrolling {
          let borderColor = MaisTheme.outline.opacity(0.8)
          Button {
            followsLatest = true
            withAnimation(reduceMotion ? nil : .easeOut(duration: 0.24)) {
              proxy.scrollTo("chat-bottom", anchor: .bottom)
            }
          } label: {
            Group {
              if thinkingLabel != nil {
                TimelineView(.animation(minimumInterval: 1.0 / 30, paused: reduceMotion || !active || !isSelected)) { context in
                  ThinkingDots(elapsed: reduceMotion ? 0 : context.date.timeIntervalSinceReferenceDate,
                               pulsesOpacity: false)
                }
              } else {
                Image(systemName: "arrow.down")
                  .font(.system(size: 18, weight: .medium))
              }
            }
            .foregroundStyle(borderColor)
            .frame(width: 44, height: 44)
            .background(MaisTheme.chrome, in: Circle())
            .overlay { Circle().strokeBorder(borderColor) }
            .contentShape(Circle())
          }
          .buttonStyle(.plain)
          .accessibilityLabel("跳到最新消息")
          .accessibilityValue(thinkingLabel ?? "")
          .padding(.bottom, 8)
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
    VStack(alignment: .leading, spacing: 10) {
      Label("权限审批", systemImage: "lock.shield").font(.headline).foregroundStyle(MaisTheme.cyan)
      Text(approval.toolName).font(.subheadline.monospaced())
      if let reason = approval.reason { Text(reason).font(.callout) }
      HStack {
        Button(role: .destructive) {
          Task { await chat.answer(approval, allow: false) }
        } label: {
          Text("拒绝").foregroundStyle(MaisTheme.error)
            .padding(.horizontal, 13).frame(minHeight: 42).maisSolidCapsule()
        }
        .buttonStyle(.plain)
        Button {
          Task { await chat.answer(approval, allow: true) }
        } label: {
          Text("仅允许一次").font(.subheadline.weight(.semibold))
            .padding(.horizontal, 13).frame(minHeight: 42)
        }
        .buttonStyle(MaisPrimaryButtonStyle())
      }
      .disabled(chat.responding || !chat.connected)
    }
    .padding()
    .frame(maxWidth: .infinity, alignment: .leading)
    .maisPanel()
  }
}

private struct ChatComposer: View {
  let canSend: Bool
  let canStop: Bool
  let running: Bool
  let stopping: Bool
  let sending: Bool
  let supportsNonTextFiles: Bool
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
    VStack(alignment: .leading, spacing: 8) {
      if let attachmentError {
        Text(attachmentError).font(.footnote).foregroundStyle(MaisTheme.error)
      }
      if !draftAttachments.isEmpty {
        ScrollView(.horizontal) {
          HStack(spacing: 8) {
            ForEach(draftAttachments) { attachment in
              HStack(spacing: 7) {
                if let preview = attachment.thumbnail {
                  Image(uiImage: preview).resizable().scaledToFill()
                    .frame(width: 25, height: 25).clipShape(RoundedRectangle(cornerRadius: 5))
                } else {
                  Image(systemName: "doc").foregroundStyle(MaisTheme.lavender)
                }
                Text(attachment.name).lineLimit(1).frame(maxWidth: 135)
                Button {
                  draftAttachments.removeAll { $0.id == attachment.id }
                  attachmentError = nil
                } label: {
                  Image(systemName: "xmark.circle.fill").padding(5)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("移除\(attachment.name)")
                .disabled(sending)
              }
              .font(.caption)
              .padding(6)
              .maisPanel(radius: 10)
            }
          }
        }
        .scrollIndicators(.hidden)
      }
      HStack(alignment: .bottom, spacing: 6) {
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
          if importingPhoto { ProgressView().frame(width: 44, height: 44) }
          else {
            Image(systemName: "plus.circle")
              .font(.system(size: 22))
              .foregroundStyle(MaisTheme.muted)
              .frame(width: 44, height: 44)
          }
        }
        .accessibilityLabel("添加图片或文件")
        .disabled(sending || importingPhoto)

        TextField("输入消息", text: $draft, prompt: Text("输入消息").foregroundColor(MaisTheme.muted), axis: .vertical)
          .focused(focused)
          .font(.subheadline)
          .lineLimit(1...5)
          .padding(.vertical, 12)
          .frame(minHeight: 44)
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
            .font(.system(size: 17, weight: .semibold))
            .frame(width: 44, height: 44)
        }
        .buttonStyle(MaisPrimaryButtonStyle())
        .accessibilityLabel(showsStop ? (stopping ? "正在停止" : "停止生成") : "发送")
        .disabled(showsStop ? !canStop : !canSend || !hasDraft || importingPhoto)
      }
      .padding(5)
      .maisGlassCapsule()
    }
    .padding(.horizontal, 16)
    .padding(.top, 5)
    .padding(.bottom, 5)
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

  static func == (lhs: MessageBubble, rhs: MessageBubble) -> Bool {
    lhs.message == rhs.message && lhs.streaming == rhs.streaming && lhs.unconfirmed == rhs.unconfirmed
  }

  var body: some View {
    let own = message.role == "user"
    let shape = UnevenRoundedRectangle(
      topLeadingRadius: own ? 15 : 4, bottomLeadingRadius: 15,
      bottomTrailingRadius: 15, topTrailingRadius: own ? 4 : 15
    )
    HStack(alignment: .top, spacing: 8) {
      if own { Spacer(minLength: 54) }
      else { MaisAgentMark(size: 28).padding(.top, 2) }
      VStack(alignment: own ? .trailing : .leading, spacing: 6) {
        messageContent(own: own)
          .font(.subheadline)
          .lineSpacing(3)
          .foregroundStyle(own ? MaisTheme.onLavender : MaisTheme.ink)
          .textSelection(.enabled)
          .padding(.horizontal, 13)
          .padding(.vertical, 11)
          .background(own ? MaisTheme.lavender : MaisTheme.card, in: shape)
          .overlay {
            if !own { shape.strokeBorder(MaisTheme.outline.opacity(0.62)).allowsHitTesting(false) }
          }
          .contextMenu {
            Button {
              UIPasteboard.general.string = message.text
            } label: {
              Label("复制消息", systemImage: "doc.on.doc")
            }
          }
        if !streaming { metadata(own: own) }
      }
      .layoutPriority(1)
      if !own { Spacer(minLength: 15) }
    }
  }

  @ViewBuilder
  private func metadata(own: Bool) -> some View {
    HStack(spacing: 10) {
      if !own {
        Button {
          UIPasteboard.general.string = message.text
        } label: {
          Image(systemName: "doc.on.doc").padding(.vertical, 3).padding(.trailing, 6)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("复制消息")
      }
      if let time = message.time {
        Text(Date(timeIntervalSince1970: time / 1_000), style: .time).monospacedDigit()
      }
      if unconfirmed { Text("发送未确认").foregroundStyle(MaisTheme.error) }
    }
    .font(.caption2)
    .foregroundStyle(MaisTheme.muted)
    .padding(.horizontal, 3)
  }

  @ViewBuilder
  private func messageContent(own: Bool) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      if let attachments = message.attachments {
        ForEach(Array(attachments.enumerated()), id: \.offset) { _, attachment in
          if attachment.isImage {
            MessageImage(attachment: attachment, loadImage: loadImage)
          } else {
            Label(attachment.name, systemImage: "doc")
              .font(.caption.weight(.medium))
              .lineLimit(2)
          }
        }
      }
      if own {
        if !message.text.isEmpty { Text(message.text) }
      } else {
        ForEach(Array(MarkdownBlockCache.blocks(for: message.text).enumerated()), id: \.offset) { _, block in
          if block.code {
            VStack(alignment: .leading, spacing: 6) {
              Button {
                UIPasteboard.general.string = block.text
              } label: {
                Label("复制代码", systemImage: "doc.on.doc").font(.caption)
              }
              ScrollView(.horizontal) { Text(block.text).font(.system(.footnote, design: .monospaced)) }
            }
            .padding(10)
            .maisPanel(radius: 9, fill: MaisTheme.inset)
          } else if let attributed = block.attributed {
            Text(attributed)
          } else {
            Text(block.text)
          }
        }
      }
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
      } else {
        VStack(spacing: 8) {
          ProgressView().tint(MaisTheme.accent)
          Text("正在加载图片…").font(.caption)
        }
        .accessibilityElement(children: .combine)
      }
    }
    .frame(width: 232, height: 184)
    .background(MaisTheme.inset.opacity(0.16))
    .clipShape(RoundedRectangle(cornerRadius: 9))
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

private struct ThinkingDots: View {
  let elapsed: TimeInterval
  var pulsesOpacity = true

  var body: some View {
    HStack(spacing: 4) {
      ForEach(0..<3) { index in
        let phase = max(0, elapsed - Double(index) * 0.18).truncatingRemainder(dividingBy: 1.3) / 1.3
        let pulse = phase < 0.8 ? pow(sin(phase * .pi / 0.8), 2) : 0
        Circle()
          .frame(width: 5, height: 5)
          .opacity(pulsesOpacity ? 0.38 + 0.58 * pulse : 1)
          .scaleEffect(0.88 + 0.24 * pulse)
      }
    }
    .accessibilityHidden(true)
  }
}

private struct ThinkingPill: View {
  let label: String
  var active = true
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var start = Date()
  @State private var isVisible = false

  private let orbitColors: [Gradient.Stop] = [
    .init(color: .white.opacity(0.08), location: 0),
    .init(color: .purple, location: 34.0 / 360),
    .init(color: MaisTheme.cyan, location: 68.0 / 360),
    .init(color: .mint, location: 96.0 / 360),
    .init(color: MaisTheme.lavender, location: 126.0 / 360),
    .init(color: .white.opacity(0.08), location: 170.0 / 360),
    .init(color: .white.opacity(0.08), location: 1)
  ]

  var body: some View {
    TimelineView(.animation(minimumInterval: 1.0 / 30, paused: reduceMotion || !active || !isVisible)) { context in
      let elapsed = reduceMotion ? 0 : max(0, context.date.timeIntervalSince(start))
      let angle = Angle.degrees(elapsed.truncatingRemainder(dividingBy: 3.2) * 360 / 3.2)
      let orbit = AngularGradient(stops: orbitColors, center: .center, angle: angle)

      HStack(spacing: 10) {
        ThinkingDots(elapsed: elapsed)
        Text(label).font(.footnote.weight(.medium))
      }
      .foregroundStyle(MaisTheme.ink)
      .padding(.horizontal, 15)
      .padding(.vertical, 7)
      .background(.linearGradient(colors: [MaisTheme.inset, MaisTheme.chrome], startPoint: .top, endPoint: .bottom), in: Capsule())
      .padding(1.5)
      .background(orbit, in: Capsule())
      .shadow(color: MaisTheme.accent.opacity(0.42), radius: 6)
    }
    .onAppear { isVisible = true }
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
      Label("等待回答", systemImage: "questionmark.bubble")
        .font(.headline).foregroundStyle(MaisTheme.cyan)
      ForEach(question.questions) { item in
        VStack(alignment: .leading, spacing: 8) {
          Text(item.question).font(.subheadline.weight(.semibold))
          if let detail = item.detail { Text(detail).font(.footnote).foregroundStyle(.secondary) }
          ForEach(item.options ?? [], id: \.label) { option in
            let selected = selections[item.id]?.contains(option.label) == true
            Button {
              if item.multiSelect == true {
                if selected { selections[item.id]?.remove(option.label) }
                else { selections[item.id, default: []].insert(option.label) }
              } else {
                selections[item.id] = selected ? [] : [option.label]
              }
            } label: {
              HStack(alignment: .top, spacing: 8) {
                Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                  .foregroundStyle(selected ? MaisTheme.lavender : MaisTheme.muted)
                VStack(alignment: .leading, spacing: 2) {
                  Text(option.label)
                  if let description = option.description {
                    Text(description).font(.caption).foregroundStyle(.secondary)
                  }
                }
                Spacer()
              }
              .frame(maxWidth: .infinity, alignment: .leading)
              .padding(10)
              .maisPanel(radius: 10, fill: selected ? MaisTheme.accent.opacity(0.22) : MaisTheme.inset)
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(selected ? [.isSelected] : [])
          }
          TextField("自填答案", text: Binding(
            get: { custom[item.id] ?? "" }, set: { custom[item.id] = $0 }
          ))
          .font(.subheadline)
          .padding(10)
          .maisPanel(radius: 10, fill: MaisTheme.inset)
        }
      }
      Button {
        submit(answers)
      } label: {
        Text("提交回答").font(.subheadline.weight(.semibold))
          .padding(.horizontal, 14).frame(minHeight: 42)
      }
        .buttonStyle(MaisPrimaryButtonStyle())
        .disabled(!answers.contains { !$0.selected.isEmpty || !$0.custom.isEmpty })
    }
    .disabled(disabled)
    .padding()
    .frame(maxWidth: .infinity, alignment: .leading)
    .maisPanel()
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
