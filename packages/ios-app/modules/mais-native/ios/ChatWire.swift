import Foundation

struct DraftAttachment: Identifiable {
  static let maxBytes = 5 * 1_024 * 1_024
  static let imageTypes: Set<String> = ["image/png", "image/jpeg", "image/webp", "image/gif"]

  let id = UUID()
  let name: String
  let mimeType: String
  let data: Data

  var isImage: Bool { Self.imageTypes.contains(mimeType) }

  var messageAttachment: MessageAttachment {
    MessageAttachment(kind: isImage ? "image" : "file", name: name, imageData: isImage ? data : nil)
  }

  var block: [String: Any] {
    if isImage {
      return ["type": "image", "mediaType": mimeType, "data": data.base64EncodedString(), "name": name]
    }
    return ["type": "file", "name": name, "mimeType": mimeType, "size": data.count, "dataBase64": data.base64EncodedString()]
  }
}

struct MessageAttachment: Decodable {
  struct Reference: Decodable {
    let attachmentId: String
    let mediaType: String
    let bytes: Int
    let width: Int
    let height: Int
    let name: String?
  }

  let kind: String
  let name: String
  var previewUrl: String? = nil
  var imageData: Data? = nil
  var nodeReference: Reference? = nil
  var nodePath: String? = nil

  private enum CodingKeys: String, CodingKey { case kind, name, previewUrl }

  var isImage: Bool { kind == "image" }

  var imageKey: String? { previewUrl ?? nodeReference?.attachmentId ?? nodePath }
}

struct ChatMessage: Decodable, Identifiable {
  let id: String
  let seq: Int
  let role: String
  var text: String
  let requestId: String?
  let time: Double?
  var attachments: [MessageAttachment]?
  var presentationID: String? = nil

  var rowID: String { presentationID ?? id }

  private enum CodingKeys: String, CodingKey { case id, seq, role, text, requestId, time, attachments }

  init(id: String, seq: Int, role: String, text: String, requestId: String? = nil, time: Double? = nil,
       attachments: [MessageAttachment]? = nil) {
    self.id = id
    self.seq = seq
    self.role = role
    self.text = text
    self.requestId = requestId
    self.time = time
    self.attachments = attachments
  }
}

struct Approval: Decodable {
  let eventId: String?
  let approvalId: String?
  let toolName: String
  let reason: String?
  var rpcId: String? = nil

  var id: String { eventId ?? rpcId ?? approvalId ?? "" }
}

struct Question: Decodable {
  let eventId: String?
  let callId: String?
  let state: String?
  let taskId: String?
  let questions: [Item]
  var rpcId: String? = nil

  var id: String { eventId ?? rpcId ?? callId ?? "" }

  struct Item: Decodable, Identifiable {
    let id: String
    let question: String
    let detail: String?
    let options: [Option]?
    let multiSelect: Bool?
  }

  struct Option: Decodable {
    let label: String
    let description: String?
  }

  struct Answer {
    let id: String
    let selected: [String]
    let custom: String

    var body: [String: Any] {
      var answer: [String: Any] = ["id": id, "selected": selected]
      if !custom.isEmpty { answer["custom"] = custom }
      return answer
    }
  }
}

struct BotPage: Decodable {
  let sessionId: String?
  let messages: [ChatMessage]
  let running: Bool
  let hasMore: Bool
  let earliestSeq: Int?
  let pendingQuestion: Question?
  let pendingApproval: Approval?
}

struct BotEvent: Decodable {
  let type: String
  let message: ChatMessage?
  let running: Bool?
  let error: String?
  let question: Question?
  let approval: Approval?
  let eventId: String?
}

struct HubNode: Decodable, Identifiable, Hashable {
  struct Capabilities: Decodable, Hashable {
    let hasTypertGateway: Bool
  }

  let serverId: String
  let displayName: String
  let status: String
  let dshCapabilities: Capabilities?
  var id: String { serverId }
  var online: Bool { status == "online" }
}

struct NodeSession: Decodable, Identifiable, Hashable {
  let serverId: String
  let sessionId: String
  var running: Bool
  var title: String?
  let origin: String?
  let parentSessionId: String?
  var cwd: String? = nil

  var id: String { sessionId }
  var label: String { title.flatMap { $0.isEmpty ? nil : $0 } ?? "会话 \(sessionId.prefix(8))" }
}

struct RecentBotRecord: Decodable, Identifiable, Hashable {
  let serverId: String
  let sessionId: String
  let openedAt: Int64
  var title: String? = nil
  var serverName: String? = nil
  var modelLabel: String? = nil
  var cwd: String? = nil
  var summaryText: String? = nil
  var lastMessageText: String? = nil
  var lastMessageAt: Int64? = nil
  var updatedAt: Int64? = nil

  var id: String { "\(serverId)::\(sessionId)" }
  var label: String {
    guard let title = title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty else {
      return "会话 \(sessionId.prefix(8))"
    }
    return title
  }

  var body: [String: Any] {
    func bounded(_ value: String?, limit: Int) -> String? {
      guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
        return nil
      }
      return String(trimmed.prefix(limit))
    }
    func positive(_ value: Int64?) -> Int64? {
      guard let value, value > 0, value <= 8_640_000_000_000_000 else { return nil }
      return value
    }

    var payload: [String: Any] = [
      "serverId": String(serverId.trimmingCharacters(in: .whitespacesAndNewlines).prefix(128)),
      "sessionId": String(sessionId.trimmingCharacters(in: .whitespacesAndNewlines).prefix(128)),
      "openedAt": positive(openedAt) ?? Int64(Date().timeIntervalSince1970 * 1000)
    ]
    if let title = bounded(title, limit: 256) { payload["title"] = title }
    if let serverName = bounded(serverName, limit: 256) { payload["serverName"] = serverName }
    if let modelLabel = bounded(modelLabel, limit: 256) { payload["modelLabel"] = modelLabel }
    if let cwd = bounded(cwd, limit: 1024) { payload["cwd"] = cwd }
    if let summaryText = bounded(summaryText, limit: 512) { payload["summaryText"] = summaryText }
    if let lastMessageText = bounded(lastMessageText, limit: 512) { payload["lastMessageText"] = lastMessageText }
    if let lastMessageAt = positive(lastMessageAt) { payload["lastMessageAt"] = lastMessageAt }
    if let updatedAt = positive(updatedAt) { payload["updatedAt"] = updatedAt }
    return payload
  }
}

struct JoinedBotSession: Decodable, Identifiable, Hashable {
  let shareId: String
  let serverId: String
  let sessionId: String
  let label: String
  let alias: String?
  let online: Bool
  let canSend: Bool

  var id: String { "\(serverId)::\(sessionId)" }
  var displayName: String {
    if let alias = alias?.trimmingCharacters(in: .whitespacesAndNewlines), !alias.isEmpty {
      return alias
    }
    let trimmed = label.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? "会话 \(sessionId.prefix(8))" : trimmed
  }
}

struct NodeHistory: Decodable {
  struct Entry: Decodable {
    let event: NodeEvent
  }

  let events: [Entry]
  let hasMore: Bool
}

struct NodeEvent: Decodable {
  struct Content: Decodable {
    let type: String
    let text: String?
    let texts: [String]?
    let name: String?
    let data: String?
    let url: String?
    let path: String?
    let attachment: MessageAttachment.Reference?

    var publicText: String { type == "text" ? text ?? "" : "" }

    var messageAttachment: MessageAttachment? {
      switch type {
      case "image":
        MessageAttachment(kind: type, name: name ?? attachment?.name ?? "图片",
                          previewUrl: url, imageData: data.flatMap { Data(base64Encoded: $0) },
                          nodeReference: attachment, nodePath: path)
      case "file": MessageAttachment(kind: type, name: name ?? attachment?.name ?? "文件")
      default: nil
      }
    }
  }

  struct Payload: Decodable {
    struct Source: Decodable {
      let kind: String?
      let rpcId: String?
    }
    struct Message: Decodable { let content: [Content]? }

    let source: Source?
    let content: [Content]?
    let chunk: Content?
    let message: Message?
    let messageId: String?
    let fromResource: Bool?
  }

  let seq: Int
  let type: String
  let time: Double?
  let data: Payload

  private enum CodingKeys: String, CodingKey { case seq, type, time, data }

  init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    seq = try container.decode(Int.self, forKey: .seq)
    type = try container.decode(String.self, forKey: .type)
    time = try container.decodeIfPresent(Double.self, forKey: .time)
    switch type {
    case "user/message", "assistant/message", "assistant/chunk":
      data = try container.decode(Payload.self, forKey: .data)
    default:
      data = Payload(source: nil, content: nil, chunk: nil, message: nil, messageId: nil, fromResource: nil)
    }
  }

  static func timeline(_ events: [NodeEvent]) -> (messages: [ChatMessage], openReply: Bool) {
    var messages: [ChatMessage] = []
    var active: Int?
    var identified: [String: Int] = [:]

    for event in events {
      switch event.type {
      case "turn/start", "turn/end":
        active = nil
        identified.removeAll()
      case "user/message":
        active = nil
        identified.removeAll()
        guard event.data.source?.kind == "user", event.data.fromResource != true else { continue }
        let content = event.data.content ?? []
        let text = content.map(\.publicText).joined()
        let attachments = content.compactMap(\.messageAttachment)
        if !text.isEmpty || !attachments.isEmpty {
          messages.append(ChatMessage(id: "node-\(event.seq)", seq: event.seq, role: "user",
                                      text: text, requestId: event.data.source?.rpcId, time: event.time, attachments: attachments))
        }
      case "assistant/chunk", "assistant/message":
        guard event.data.fromResource != true else { continue }
        let delta = event.type == "assistant/chunk"
        let text: String
        let attachments: [MessageAttachment]
        if delta {
          attachments = []
          switch event.data.chunk?.type {
          case "text-delta": text = event.data.chunk?.text ?? ""
          case "text-chunks": text = event.data.chunk?.texts?.joined() ?? ""
          default: text = ""
          }
        } else {
          guard event.data.source?.kind == "model" || event.data.source == nil else { continue }
          let content = event.data.message?.content ?? []
          text = content.map(\.publicText).joined()
          attachments = content.compactMap(\.messageAttachment)
        }
        guard !text.isEmpty || !attachments.isEmpty else { continue }
        let messageId = event.data.messageId
        let index = messageId.map { identified[$0] } ?? active
        if let index {
          if !text.isEmpty { messages[index].text = delta ? messages[index].text + text : text }
          if !attachments.isEmpty { messages[index].attachments = attachments }
          active = index
        } else {
          active = messages.count
          if let messageId { identified[messageId] = messages.count }
          messages.append(ChatMessage(id: "node-\(event.seq)", seq: event.seq, role: "assistant",
                                      text: text, time: event.time, attachments: attachments))
        }
        if !delta { active = nil }
      default:
        break
      }
    }
    return (messages, active != nil)
  }
}

struct HubDownlink {
  let serverId: String
  let channel: String
  let rpcId: String?
  let body: [String: Any]

  var sessionId: String? { body["sessionId"] as? String }
  var type: String? { body["type"] as? String }

  init?(_ message: URLSessionWebSocketTask.Message) throws {
    let bytes: Data
    switch message {
    case .data(let data): bytes = data
    case .string(let string): bytes = Data(string.utf8)
    @unknown default: return nil
    }
    guard let json = try JSONSerialization.jsonObject(with: bytes) as? [String: Any],
          let serverId = json["serverId"] as? String,
          let channel = json["channel"] as? String,
          let body = json[channel == "acp" ? "notification" : "frame"] as? [String: Any] else { return nil }
    self.serverId = serverId
    self.channel = channel
    self.rpcId = json["rpcId"] as? String
    self.body = body
  }

  static func decode<Value: Decodable>(_ value: Any?) -> Value? {
    guard let value, JSONSerialization.isValidJSONObject(value),
          let bytes = try? JSONSerialization.data(withJSONObject: value) else { return nil }
    return try? JSONDecoder().decode(Value.self, from: bytes)
  }
}
