import Foundation

enum GroupScopeKind: String, Codable, Equatable {
  case auto
  case host
  case members
  case all
}

enum GroupContextMode: String, Codable, Equatable {
  case original
  case dedicated
}

enum GroupChatLabels {
  private static let activeRoundStatuses: Set<String> = ["planning", "collecting", "summarizing"]

  static func isActiveRound(_ status: String) -> Bool {
    activeRoundStatuses.contains(status)
  }

  static func roundStatus(_ status: String) -> String {
    switch status {
    case "queued": "排队中"
    case "planning": "主 Bot 分工中"
    case "collecting": "收集回复中"
    case "summarizing": "总结中"
    case "completed": "已完成"
    case "ended": "已结束"
    case "failed": "已失败"
    default: status
    }
  }

  static func callStatus(_ status: String) -> String {
    switch status {
    case "pending": "待派发"
    case "waiting_idle": "等待空闲"
    case "dispatched": "已入队"
    case "replied": "已回复"
    case "timeout": "超时未派发"
    case "offline": "离线跳过"
    case "stopped": "已停止"
    case "unconfirmed": "待核实"
    default: status
    }
  }

  static func cardOrigin(_ calls: [GroupCall]) -> String {
    let origins = Set(calls.map(\.origin))
    if origins.contains("user_append") { return "补充点名" }
    if origins.contains("followup") { return "主 Bot · 追问" }
    return "主 Bot · 主持分工"
  }

  static func scopePreview(
    scopeKind: GroupScopeKind,
    memberIds: [String],
    members: [GroupMember]
  ) -> String {
    switch scopeKind {
    case .host: return "仅主 Bot"
    case .all: return "全员回答"
    case .members where !memberIds.isEmpty:
      let byID = Dictionary(members.map { ($0.memberId, $0) }, uniquingKeysWith: { first, _ in first })
      return memberIds.map { id in
        if let member = byID[id] { return "@\(member.label)" }
        return "@未知成员"
      }.joined(separator: "、")
    default:
      return "未指定（由主 Bot 按需分工）"
    }
  }
}

struct GroupInfo: Decodable, Identifiable, Equatable {
  let groupId: String
  let creatorOwner: String
  let runtimeOwner: String
  let name: String
  let hostSessionId: String
  let hostCwd: String?
  let hostAgentPreset: String?
  let hostGeneration: Int
  let pinned: Bool
  let memberVersion: Int
  let lastActivityAt: Double
  let createdAt: Double
  let updatedAt: Double

  var id: String { groupId }
}

struct GroupMember: Decodable, Identifiable, Equatable {
  let memberId: String
  let groupId: String
  let shareId: String
  let serverId: String
  let sessionId: String
  let contextMode: String
  let label: String
  let role: String?
  let position: Int
  let active: Bool
  let createdAt: Double

  var id: String { memberId }
}

struct GroupActiveRoundSummary: Decodable, Equatable {
  let roundId: String
  let status: String
  let replied: Int
  let total: Int
}

struct GroupListItem: Decodable, Identifiable, Equatable {
  let groupId: String
  let creatorOwner: String
  let runtimeOwner: String
  let name: String
  let hostSessionId: String
  let hostCwd: String?
  let hostAgentPreset: String?
  let hostGeneration: Int
  let pinned: Bool
  let memberVersion: Int
  let lastActivityAt: Double
  let createdAt: Double
  let updatedAt: Double
  let members: [GroupMember]
  let activeRound: GroupActiveRoundSummary?

  var id: String { groupId }
  var activeMemberCount: Int { members.reduce(0) { $0 + ($1.active ? 1 : 0) } }

  init(
    from info: GroupInfo,
    members: [GroupMember],
    activeRound: GroupActiveRoundSummary?
  ) {
    self.groupId = info.groupId
    self.creatorOwner = info.creatorOwner
    self.runtimeOwner = info.runtimeOwner
    self.name = info.name
    self.hostSessionId = info.hostSessionId
    self.hostCwd = info.hostCwd
    self.hostAgentPreset = info.hostAgentPreset
    self.hostGeneration = info.hostGeneration
    self.pinned = info.pinned
    self.memberVersion = info.memberVersion
    self.lastActivityAt = info.lastActivityAt
    self.createdAt = info.createdAt
    self.updatedAt = info.updatedAt
    self.members = members
    self.activeRound = activeRound
  }
}

struct GroupRound: Decodable, Identifiable, Equatable {
  let roundId: String
  let groupId: String
  let clientMessageId: String
  let userMessageId: String
  let userText: String
  let scopeKind: String
  let scopeMemberIds: [String]
  let quoteMessageIds: [String]
  let status: String
  let batch: Int
  let autoFollowupUsed: Bool
  let version: Int
  let summaryVersion: Int
  let hasLateReplies: Bool
  let activeHostTurnId: String?
  let failureReason: String?
  let createdAt: Double
  let startedAt: Double?
  let endedAt: Double?
  let updatedAt: Double

  var id: String { roundId }
}

struct GroupCall: Decodable, Identifiable, Equatable {
  let callId: String
  let groupId: String
  let roundId: String
  let batch: Int
  let memberId: String
  let memberLabel: String
  let role: String?
  let question: String
  let quoteMessageIds: [String]
  let origin: String
  let status: String
  let requestId: String
  let dispatchId: String?
  let deadlineAt: Double
  let memberReplyMessageId: String?
  let dispatchedAt: Double?
  let repliedAt: Double?
  let late: Bool
  let failureNote: String?
  let createdAt: Double
  let updatedAt: Double

  var id: String { callId }
}

struct GroupQuotePreview: Decodable, Equatable, Hashable {
  let messageId: String
  let authorLabel: String
  let textPreview: String
}

struct GroupMessage: Decodable, Identifiable, Equatable {
  let id: String
  let groupId: String
  let seq: Int
  let authorKind: String
  let memberId: String?
  let authorLabel: String
  let roleLabel: String?
  let kind: String
  let text: String
  let roundId: String?
  let callId: String?
  let callIds: [String]
  let questionPreview: String?
  let quoteMessageIds: [String]
  let quoteSnapshot: [GroupQuotePreview]
  let late: Bool
  let summaryVersion: Int?
  let createdAt: Double
}

struct GroupSnapshot: Decodable {
  let group: GroupInfo
  let members: [GroupMember]
  let rounds: [GroupRound]
  let calls: [GroupCall]
  let messages: [GroupMessage]
  let hasMoreMessages: Bool
  let nextBeforeSeq: Int?
  let lastEventId: Int
}

struct GroupMessagesPage: Decodable {
  let items: [GroupMessage]
  let hasMore: Bool
  let nextBeforeSeq: Int?
}

struct GroupStreamEvent: Decodable {
  let seq: Int
  let type: String
  let group: GroupInfo?
  let members: [GroupMember]?
  let round: GroupRound?
  let call: GroupCall?
  let message: GroupMessage?
}

struct GroupMutationResult: Decodable {
  let round: GroupRound?
  let call: GroupCall?
  let message: GroupMessage?
  let appended: Bool?
  let deduped: Bool?
}

struct GroupMemberDraft: Equatable {
  let shareId: String
  let contextMode: GroupContextMode

  var body: [String: Any] {
    ["shareId": shareId, "contextMode": contextMode.rawValue]
  }
}

struct GroupChatClient {
  private struct ListResponse: Decodable {
    let available: Bool?
    let groups: [GroupListItem]?
  }

  private struct GroupResponse: Decodable {
    let group: GroupInfo
    let members: [GroupMember]
  }

  private struct MembersResponse: Decodable {
    let members: [GroupMember]
  }

  private struct RemoveMemberResponse: Decodable {
    let members: [GroupMember]
    let calls: [GroupCall]
  }

  private struct CallResponse: Decodable {
    let call: GroupCall
  }

  let client: HubClient

  private func groupPath(_ groupId: String, _ subpath: String = "") -> String {
    "mais-bot/groups/\(HubClient.segment(groupId))\(subpath)"
  }

  static func sortGroups(_ items: [GroupListItem]) -> [GroupListItem] {
    items.sorted { lhs, rhs in
      if lhs.pinned != rhs.pinned { return lhs.pinned && !rhs.pinned }
      if lhs.lastActivityAt != rhs.lastActivityAt { return lhs.lastActivityAt > rhs.lastActivityAt }
      return lhs.groupId.localizedStandardCompare(rhs.groupId) == .orderedAscending
    }
  }

  func listGroups() async throws -> (available: Bool, groups: [GroupListItem]) {
    do {
      let response: ListResponse = try await client.json("mais-bot/groups")
      let available = response.available != false
      return (available, available ? Self.sortGroups(response.groups ?? []) : [])
    } catch let failure as HubFailure where failure.status == 404 || (failure.status == 503 && failure.code == "group_chat_unavailable") {
      return (false, [])
    }
  }

  func createGroup(name: String, members: [GroupMemberDraft]) async throws -> (group: GroupInfo, members: [GroupMember]) {
    let response: GroupResponse = try await client.json(
      "mais-bot/groups",
      method: "POST",
      body: [
        "name": name,
        "members": members.map(\.body)
      ]
    )
    return (response.group, response.members)
  }

  func snapshot(groupId: String) async throws -> GroupSnapshot {
    try await client.json(groupPath(groupId))
  }

  func patchGroup(groupId: String, name: String? = nil, pinned: Bool? = nil) async throws -> (group: GroupInfo, members: [GroupMember]) {
    var body: [String: Any] = [:]
    if let name { body["name"] = name }
    if let pinned { body["pinned"] = pinned }
    let response: GroupResponse = try await client.json(groupPath(groupId), method: "PATCH", body: body)
    return (response.group, response.members)
  }

  func messages(groupId: String, beforeSeq: Int? = nil, limit: Int = 50) async throws -> GroupMessagesPage {
    var query = [URLQueryItem(name: "limit", value: String(limit))]
    if let beforeSeq { query.append(URLQueryItem(name: "beforeSeq", value: String(beforeSeq))) }
    return try await client.json(groupPath(groupId, "/messages"), query: query)
  }

  func addMembers(groupId: String, members: [GroupMemberDraft]) async throws -> [GroupMember] {
    let response: MembersResponse = try await client.json(
      groupPath(groupId, "/members"),
      method: "POST",
      body: ["members": members.map(\.body)]
    )
    return response.members
  }

  func removeMember(groupId: String, memberId: String) async throws -> (members: [GroupMember], calls: [GroupCall]) {
    let response: RemoveMemberResponse = try await client.json(
      groupPath(groupId, "/members/\(HubClient.segment(memberId))"),
      method: "DELETE"
    )
    return (response.members, response.calls)
  }

  func postMessage(
    groupId: String,
    clientMessageId: String,
    text: String,
    scopeKind: GroupScopeKind,
    memberIds: [String],
    quoteMessageIds: [String],
    append: Bool
  ) async throws -> GroupMutationResult {
    try await client.json(
      groupPath(groupId, "/messages"),
      method: "POST",
      body: [
        "clientMessageId": clientMessageId,
        "text": text,
        "scopeKind": scopeKind.rawValue,
        "memberIds": memberIds,
        "quoteMessageIds": quoteMessageIds,
        "append": append
      ]
    )
  }

  func roundAction(groupId: String, roundId: String, action: String) async throws -> GroupMutationResult {
    try await client.json(
      groupPath(groupId, "/rounds/\(HubClient.segment(roundId))/\(action)"),
      method: "POST",
      body: [:]
    )
  }

  func refreshCall(groupId: String, callId: String) async throws -> GroupCall {
    let response: CallResponse = try await client.json(
      groupPath(groupId, "/calls/\(HubClient.segment(callId))/refresh"),
      method: "POST",
      body: [:]
    )
    return response.call
  }

  func continueWaitCall(groupId: String, callId: String) async throws -> GroupMutationResult {
    try await client.json(
      groupPath(groupId, "/calls/\(HubClient.segment(callId))/continue-wait"),
      method: "POST",
      body: [:]
    )
  }

  func events(groupId: String, after: Int) async throws -> URLSession.AsyncBytes {
    try await client.ndjson(
      groupPath(groupId, "/events"),
      query: [URLQueryItem(name: "after", value: String(max(0, after)))]
    )
  }
}
