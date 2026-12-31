import SwiftUI

@MainActor
final class ChatStore: ObservableObject {
  enum Target {
    case bot
    case node(HubNode, NodeSession)
  }

  private struct PendingMessage {
    let message: ChatMessage
    let afterSequence: Int
    var unconfirmed = false
  }

  private struct Transcript {
    var confirmed: [ChatMessage] = []
    var pending: [PendingMessage] = []
  }

  @Published private var transcript = Transcript() {
    didSet {
      visibleMessages = transcript.confirmed + transcript.pending.map(\.message)
    }
  }
  @Published private(set) var visibleMessages: [ChatMessage] = []
  @Published private(set) var transient: ChatMessage?
  @Published private(set) var approval: Approval?
  @Published private(set) var question: Question?
  @Published private(set) var running = false
  @Published private(set) var connected = false
  @Published private(set) var connecting = true
  @Published private(set) var sending = false
  @Published private(set) var stopping = false
  @Published private(set) var responding = false
  @Published private(set) var loadingOlder = false
  @Published private(set) var earliest: Int?
  @Published private(set) var notice: String?
  @Published private(set) var retryID = 0
  @Published private(set) var unassigned = false

  private let client: HubClient
  private let target: Target
  private let expire: () -> Void
  private var nodeHistory: [Int: NodeEvent] = [:]
  private var nodeTimeline = NodeEvent.TimelineState()
  private var maxNodeSeq = Int.min
  private var nodeFlushTask: Task<Void, Never>?
  private var liveChunkText = ""
  private var liveChunkMessageId: String?
  private var liveChunkTime: Double?
  private var acpText = ""
  private var streamID = UUID()
  private var stateVersion = 0
  @Published private var waitingForTurn = false
  private var previewBySequence: [Int: [MessageAttachment]] = [:]
  private var presentationIDs: [Int: String] = [:]
  private var botSessionId: String?

  init(client: HubClient, target: Target, expire: @escaping () -> Void) {
    self.client = client
    self.target = target
    self.expire = expire
  }

  var canSend: Bool { connected && !running && !sending && !waitingForTurn && approval == nil && question == nil }
  var canStop: Bool { connected && (running || waitingForTurn) && !stopping }
  var supportsNonTextFiles: Bool {
    if case .node(let node, _) = target { return node.dshCapabilities != nil }
    return true
  }
  var messages: [ChatMessage] { transcript.confirmed }
  var thinkingLabel: String? {
    guard connected, approval == nil, question == nil else { return nil }
    if stopping { return "已请求停止" }
    if sending { return "正在发送…" }
    if running || waitingForTurn { return "正在思考…" }
    return nil
  }

  func isUnconfirmed(_ id: String) -> Bool {
    transcript.pending.contains { $0.message.id == id && $0.unconfirmed }
  }

  func decodedImage(_ attachment: MessageAttachment, maxPixelSize: Int) async throws -> UIImage {
    let session: NodeSession?
    switch target {
    case .bot: session = nil
    case .node(_, let targetSession): session = targetSession
    }
    return try await client.decodedImage(attachment, nodeSession: session, maxPixelSize: maxPixelSize)
  }
  var canAnswerQuestion: Bool {
    guard let question else { return false }
    switch target {
    case .bot: return question.eventId != nil
    case .node(let node, _):
      return question.rpcId != nil || (node.dshCapabilities?.hasTypertGateway == true && question.callId != nil)
    }
  }

  func retry() {
    notice = nil
    retryID += 1
  }

  func follow() async {
    let id = UUID()
    streamID = id
    connecting = true
    connected = false
    defer {
      nodeFlushTask?.cancel()
      nodeFlushTask = nil
      if streamID == id {
        connecting = false
        connected = false
      }
    }
    var backoffSeconds = 1
    while !Task.isCancelled {
      do {
        switch target {
        case .bot: try await followBot()
        case .node(let node, let session): try await followNode(node, session)
        }
        throw URLError(.networkConnectionLost)
      } catch {
        guard !Task.isCancelled, streamID == id else { return }
        nodeFlushTask?.cancel()
        nodeFlushTask = nil
        let wasConnected = connected
        if wasConnected { backoffSeconds = 1 }
        connected = false
        connecting = false
        transient = nil
        if let failure = error as? HubFailure, failure.code == "native_chat_unassigned" {
          unassigned = true
          notice = "当前账号未分配主 Bot。"
          return
        }
        if wasConnected && error is URLError {
          notice = "连接中断，正在重新连接…"
          let delay = backoffSeconds
          backoffSeconds = min(backoffSeconds * 2, 15)
          try? await Task.sleep(for: .seconds(delay))
          continue
        }
        report(error)
        return
      }
    }
  }

  private func markConnected() {
    connected = true
    connecting = false
    unassigned = false
    if notice == "连接中断，正在重新连接…" { notice = nil }
  }

  private func followBot() async throws {
    let bytes = try await client.events()
    let decoder = JSONDecoder()
    for try await line in bytes.lines {
      try Task.checkCancellation()
      if line.isEmpty { continue }
      let data = Data(line.utf8)
      let event = try decoder.decode(BotEvent.self, from: data)
      switch event.type {
      case "snapshot":
        transient = nil
        applyBot(try decoder.decode(BotPage.self, from: data))
        markConnected()
      case "message":
        if let message = event.message {
          mergeBot([message])
          if message.role == "assistant" { transient = nil }
        }
      case "transient": transient = event.message
      case "state":
        if let state = event.running { updateRunning(state) }
        if let error = event.error { notice = error }
      case "approval/requested": approval = event.approval
      case "approval/resolved":
        if approval?.eventId == event.eventId { approval = nil }
      case "question/requested":
        if let incoming = event.question, incoming.taskId == nil { question = incoming }
      case "question/resolved":
        if question?.eventId == event.eventId { question = nil }
      default: break
      }
    }
  }

  private func botPage(before: Int? = nil) async throws -> BotPage {
    let query = before.map { [URLQueryItem(name: "beforeSeq", value: String($0))] } ?? []
    return try await client.json("mais-bot/chat", query: query)
  }

  private func applyBot(_ page: BotPage) {
    if let sessionId = page.sessionId {
      if let botSessionId, botSessionId != sessionId {
        transcript = Transcript(confirmed: [], pending: transcript.pending)
        earliest = nil
        transient = nil
        presentationIDs.removeAll()
        previewBySequence.removeAll()
      }
      botSessionId = sessionId
    }
    let previousOldest = messages.first?.seq
    mergeBot(page.messages)
    updateRunning(page.running)
    approval = page.pendingApproval
    question = page.pendingQuestion?.taskId == nil ? page.pendingQuestion : nil
    if let cursor = page.earliestSeq ?? page.messages.first?.seq,
       cursor <= (earliest ?? previousOldest ?? cursor) {
      earliest = page.hasMore ? cursor : nil
    }
  }

  private func mergeBot(_ incoming: [ChatMessage]) {
    var ordered = Dictionary(uniqueKeysWithValues: messages.map { ($0.seq, $0) })
    var pending = transcript.pending
    for message in incoming {
      ordered[message.seq] = reconcile(message, pending: &pending)
    }
    transcript = Transcript(confirmed: ordered.values.sorted { $0.seq < $1.seq }, pending: pending)
  }

  private func followNode(_ node: HubNode, _ session: NodeSession) async throws {
    let nodes = NodeClient(client: client)
    let sessions = try await nodes.sessions(node.serverId)
    guard let current = sessions.first(where: { $0.sessionId == session.sessionId }) else {
      throw HubFailure(status: 404, code: "session_not_found", message: "该会话已不存在。")
    }
    try Task.checkCancellation()
    let socket = try client.socket()
    socket.resume()
    defer { socket.cancel(with: .goingAway, reason: nil) }
    try await withTaskCancellationHandler {
      let subscription = try JSONSerialization.data(withJSONObject: [
        "type": "subscribe", "serverIds": [node.serverId], "sessionIds": [session.sessionId]
      ])
      try await socket.send(.string(String(decoding: subscription, as: UTF8.self)))
      let page = try await nodes.history(session)
      let projected = node.dshCapabilities?.hasTypertGateway == true
        ? try? await nodes.continuedQuestion(session) : nil
      try Task.checkCancellation()
      mergeNode(page)
      updateRunning(current.running)
      approval = nil
      question = projected
      resetLiveStream()
      transient = nil
      markConnected()
      while !Task.isCancelled {
        let message = try await socket.receive()
        try Task.checkCancellation()
        guard let event = try await Task.detached(priority: .userInitiated, operation: {
          try HubDownlink.parse(message)
        }).value, event.serverId == node.serverId else { continue }
        if event.type == "hub/node-removed" || (
          event.type == "hub/node-status" && (event.body["node"] as? [String: Any])?["status"] as? String == "offline"
        ) {
          throw HubFailure(status: 503, code: "node_offline", message: "节点已离线。")
        }
        guard event.sessionId == session.sessionId else { continue }
        try await applyNode(event, session: session, client: nodes)
      }
    } onCancel: {
      socket.cancel(with: .goingAway, reason: nil)
    }
  }

  private func applyNode(_ event: HubDownlink, session: NodeSession, client: NodeClient) async throws {
    switch event.type {
    case "host/session-status":
      if let state = event.body["running"] as? Bool { updateRunning(state) }
    case "host/agent-error":
      updateRunning(false)
      notice = event.body["message"] as? String ?? "会话运行失败。"
    case "host/session-removed":
      throw HubFailure(status: 404, code: "session_not_found", message: "该会话已不存在。")
    case "session/event":
      guard let raw = event.predecodedNodeEvent ?? HubDownlink.decode(event.body["event"]) else { return }
      if raw.type == "assistant/chunk" {
        let delta: String
        switch raw.data.chunk?.type {
        case "text-delta": delta = raw.data.chunk?.text ?? ""
        case "text-chunks": delta = raw.data.chunk?.texts?.joined() ?? ""
        default: delta = ""
        }
        guard !delta.isEmpty else { return }
        if let messageId = raw.data.messageId,
           let currentId = liveChunkMessageId,
           messageId != currentId {
          liveChunkText = delta
          liveChunkMessageId = messageId
          liveChunkTime = raw.time
        } else {
          if liveChunkMessageId == nil { liveChunkMessageId = raw.data.messageId }
          if liveChunkTime == nil { liveChunkTime = raw.time }
          liveChunkText += delta
        }
        scheduleNodeFlush()
        return
      }
      if raw.type == "assistant/message" || raw.type == "turn/start" || raw.type == "turn/end" || raw.type == "user/message" {
        liveChunkText = ""
        liveChunkMessageId = nil
        liveChunkTime = nil
      }
      nodeHistory[raw.seq] = raw
      if raw.seq > maxNodeSeq {
        maxNodeSeq = raw.seq
        nodeTimeline.append(raw)
      } else {
        rebuildNodeTimeline()
      }
      if raw.type == "turn/start" { updateRunning(true) }
      if raw.type == "turn/end" {
        updateRunning(false)
        if !acpText.isEmpty {
          let page = try await client.history(session)
          try Task.checkCancellation()
          acpText = ""
          mergeNode(page)
          return
        }
      }
      flushNodeNow()
    case "approval/requested":
      if var card: Approval = HubDownlink.decode(event.body) {
        card.rpcId = event.rpcId
        approval = card
      }
    case "approval/resolved":
      approval = nil
    case "question/requested":
      if var card: Question = HubDownlink.decode(event.body) {
        card.rpcId = event.rpcId
        question = card
      }
    case "question/resolved":
      if question?.state != "continued", question?.rpcId == event.rpcId { question = nil }
    case "session/projection":
      if event.body["key"] as? String == "userQuestions" { applyProjection(event.body["value"]) }
    case "session/projections":
      let changes = event.body["changes"] as? [[String: Any]] ?? []
      if let change = changes.last(where: { $0["key"] as? String == "userQuestions" }) {
        applyProjection(change["value"] ?? change["val"])
      }
    default:
      if event.channel == "acp", let update = event.body["update"] as? [String: Any],
         update["sessionUpdate"] as? String == "agent_message_chunk",
         let content = update["content"] as? [String: Any], content["type"] as? String == "text",
         let text = content["text"] as? String, !text.isEmpty {
        acpText += text
        scheduleNodeFlush()
      }
    }
  }

  private func applyProjection(_ value: Any?) {
    let projection: NodeClient.Projections.Values.Questions? = HubDownlink.decode(value)
    if var card = projection?.active.last {
      if card.callId == question?.callId, card.state != "continued" { card.rpcId = question?.rpcId }
      question = card
    } else if question?.callId != nil {
      question = nil
    }
  }

  private func mergeNode(_ page: NodeHistory) {
    let previousOldest = nodeHistory.keys.min()
    for entry in page.events { nodeHistory[entry.event.seq] = entry.event }
    if let cursor = page.events.first?.event.seq, cursor <= (previousOldest ?? cursor) {
      earliest = page.hasMore ? cursor : nil
    }
    rebuildNodeTimeline()
    flushNodeNow()
  }

  private func rebuildNodeTimeline() {
    let sorted = nodeHistory.values.sorted { $0.seq < $1.seq }
    maxNodeSeq = sorted.last?.seq ?? Int.min
    nodeTimeline = NodeEvent.timeline(sorted)
  }

  private func scheduleNodeFlush() {
    guard nodeFlushTask == nil else { return }
    nodeFlushTask = Task { @MainActor [weak self] in
      try? await Task.sleep(for: .milliseconds(33))
      guard let self, !Task.isCancelled else { return }
      self.nodeFlushTask = nil
      self.renderNode()
    }
  }

  private func flushNodeNow() {
    nodeFlushTask?.cancel()
    nodeFlushTask = nil
    renderNode()
  }

  private func resetLiveStream() {
    liveChunkText = ""
    liveChunkMessageId = nil
    liveChunkTime = nil
    acpText = ""
  }

  private func renderNode() {
    var pending = transcript.pending
    var confirmed = nodeTimeline.messages.map { reconcile($0, pending: &pending) }
    var streaming: ChatMessage?
    if !liveChunkText.isEmpty {
      streaming = ChatMessage(id: "node-live", seq: 0, role: "assistant", text: liveChunkText, time: liveChunkTime)
    } else if !acpText.isEmpty {
      if nodeTimeline.openReply, let last = confirmed.last, last.role == "assistant" {
        var reply = confirmed.removeLast()
        reply.text += acpText
        streaming = reply
      } else {
        streaming = ChatMessage(id: "acp-live", seq: 0, role: "assistant", text: acpText)
      }
    }
    transcript = Transcript(confirmed: confirmed, pending: pending)
    transient = streaming
  }

  private func reconcile(_ message: ChatMessage, pending: inout [PendingMessage]) -> ChatMessage {
    guard message.role == "user" else { return message }
    var result = message
    if let index = pending.firstIndex(where: { entry in
      if let requestId = message.requestId { return requestId == entry.message.requestId }
      return message.seq > entry.afterSequence && message.text == entry.message.text
        && (message.attachments ?? []).map(\.kind) == (entry.message.attachments ?? []).map(\.kind)
    }) {
      let entry = pending.remove(at: index)
      presentationIDs[message.seq] = entry.message.rowID
      if let images = entry.message.attachments, images.contains(where: { $0.imageData != nil }),
         images.map(\.kind) == message.attachments?.map(\.kind) {
        previewBySequence[message.seq] = images
        if previewBySequence.count > 3, let oldest = previewBySequence.keys.min() {
          previewBySequence.removeValue(forKey: oldest)
        }
      }
      if entry.unconfirmed && notice == "发送结果未确认，请先查看会话。" { notice = nil }
    }
    result.presentationID = presentationIDs[message.seq]
    if let previews = previewBySequence[message.seq], let attachments = result.attachments {
      result.attachments = attachments.enumerated().map { index, attachment in
        guard attachment.isImage, attachment.imageData == nil,
              previews.indices.contains(index) else { return attachment }
        var withPreview = attachment
        withPreview.imageData = previews[index].imageData
        return withPreview
      }
    }
    return result
  }

  private func updateRunning(_ state: Bool) {
    stateVersion += 1
    running = state
    waitingForTurn = false
    if !state {
      liveChunkText = ""
      liveChunkMessageId = nil
      liveChunkTime = nil
      transient = nil
      stopping = false
      approval = nil
      question = nil
    }
  }

  func loadOlder() async {
    guard let cursor = earliest, !loadingOlder else { return }
    loadingOlder = true
    defer { loadingOlder = false }
    do {
      switch target {
      case .bot:
        let page = try await botPage(before: cursor)
        guard page.sessionId == nil || page.sessionId == botSessionId else { return }
        mergeBot(page.messages)
        earliest = page.hasMore ? page.earliestSeq ?? page.messages.first?.seq : nil
      case .node(_, let session):
        let page = try await NodeClient(client: client).history(session, before: cursor)
        mergeNode(page)
        if page.events.isEmpty { earliest = nil }
      }
    } catch { report(error) }
  }

  func send(text rawDraft: String, attachments: [DraftAttachment]) async -> Bool {
    let text = rawDraft.trimmingCharacters(in: .whitespacesAndNewlines)
    let hasContent = !text.isEmpty || !attachments.isEmpty
    guard canSend, hasContent else { return false }
    sending = true
    notice = nil
    let version = stateVersion
    let id = UUID().uuidString
    let message = ChatMessage(id: id, seq: 0, role: "user", text: text, requestId: id,
                              time: Date().timeIntervalSince1970 * 1_000, attachments: attachments.map(\.messageAttachment))
    transcript.pending.append(PendingMessage(message: message, afterSequence: messages.last?.seq ?? 0))
    var content = attachments.map(\.block)
    if !text.isEmpty { content.append(["type": "text", "text": text]) }
    defer { sending = false }
    do {
      switch target {
      case .bot:
        if attachments.isEmpty {
          let _: HubReceipt = try await client.json("mais-bot/chat/prompt", body: [
            "requestId": id, "text": text, "mode": "queue"
          ])
        } else {
          try await client.sendNativeAttachments(requestId: id, content: content)
        }
      case .node(_, let session):
        try await NodeClient(client: client).prompt(session, content: content, requestId: id)
      }
      if stateVersion == version { waitingForTurn = true }
      return true
    } catch {
      guard let index = transcript.pending.firstIndex(where: { $0.message.id == id }) else { return true }
      if (error as? HubFailure)?.code == "native_prompt_unconfirmed" || error is URLError {
        transcript.pending[index].unconfirmed = true
        notice = "发送结果未确认，请先查看会话。"
        return true
      } else {
        transcript.pending.remove(at: index)
        report(error)
        return false
      }
    }
  }

  func stop() async {
    guard canStop else { return }
    stopping = true
    do {
      switch target {
      case .bot:
        let _: HubReceipt = try await client.json("mais-bot/chat/cancel", body: [:])
      case .node(_, let session): try await NodeClient(client: client).stop(session)
      }
    } catch {
      stopping = false
      report(error)
    }
  }

  func answer(_ card: Approval, allow: Bool) async {
    guard connected, !responding, approval?.id == card.id else { return }
    responding = true
    defer { responding = false }
    let outcome = allow ? "allowed-once" : "rejected"
    do {
      switch target {
      case .bot:
        guard let id = card.eventId else { return }
        let _: HubReceipt = try await client.json("mais-bot/chat/respond", body: [
          "kind": "approval", "eventId": id, "outcome": outcome
        ])
      case .node(_, let session):
        guard let id = card.rpcId, let approvalId = card.approvalId else { return }
        let accepted = try await NodeClient(client: client).respond(session, rpcId: id, kind: "approval",
          payload: ["approvalId": approvalId, "outcome": outcome])
        guard accepted else { throw outdatedInteraction }
      }
      if approval?.id == card.id { approval = nil }
    } catch { interactionFailed(error) }
  }

  func answer(_ card: Question, answers: [Question.Answer]) async {
    guard connected, !responding, question?.id == card.id, canAnswerQuestion else { return }
    responding = true
    defer { responding = false }
    do {
      switch target {
      case .bot:
        guard let id = card.eventId else { return }
        var body: [String: Any] = ["kind": "question", "eventId": id, "answers": answers.map(\.body)]
        if let callId = card.callId { body["callId"] = callId }
        let _: HubReceipt = try await client.json("mais-bot/chat/respond", body: body)
      case .node(let node, let session):
        let nodes = NodeClient(client: client)
        var accepted = false
        if let id = card.rpcId, card.state != "continued" {
          var payload: [String: Any] = ["answer": ["answers": answers.map(\.body)]]
          if let callId = card.callId { payload["callId"] = callId }
          accepted = try await nodes.respond(session, rpcId: id, kind: "question", payload: payload)
        }
        if !accepted, node.dshCapabilities?.hasTypertGateway == true, let callId = card.callId {
          accepted = try await nodes.answerProjected(session, callId: callId, answers: answers)
        }
        guard accepted else { throw outdatedInteraction }
      }
      if question?.id == card.id { question = nil }
    } catch { interactionFailed(error) }
  }

  private var outdatedInteraction: HubFailure {
    HubFailure(status: 409, code: "pending_interaction_not_found", message: "请求已失效或已被处理。")
  }

  private func interactionFailed(_ error: Error) {
    report(error)
    if (error as? HubFailure)?.code == outdatedInteraction.code { retryID += 1 }
  }

  private func report(_ error: Error) {
    if (error as? HubFailure)?.status == 401 { expire() }
    else if !Task.isCancelled { notice = error.localizedDescription }
  }
}
